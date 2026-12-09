import type { Subprocess } from "bun";
import type { DbConnectionConfig } from "../config/schema";
import { groupColumns, type DbAdapter, type QueryOptions, type QueryResult } from "./types";

/**
 * MSSQL'e parolasız Windows girişi (Integrated Security / SSPI).
 *
 * Node tarafındaki sürücü (tedious) bunu desteklemediği için, Windows'ta her zaman bulunan
 * .NET `System.Data.SqlClient` kullanılır. Arka planda tek bir PowerShell süreci açılır,
 * bağlantıyı açık tutar ve sorguları satır satır JSON olarak alıp verir.
 *
 * Giriş, exe'yi çalıştıran Windows hesabıyla yapılır. Bot Windows servisi olarak
 * çalışıyorsa servisin hesabı kullanılır.
 */

const HELPER = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding $false
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$stdout = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$stdout.AutoFlush = $true
function Send($o) { $stdout.WriteLine((ConvertTo-Json -InputObject $o -Depth 6 -Compress)) }
try {
  $conn = New-Object System.Data.SqlClient.SqlConnection($env:WPO_MSSQL_CS)
  $conn.Open()
  Send @{ ready = $true }
} catch {
  Send @{ ready = $false; error = $_.Exception.Message }
  exit 1
}
while ($true) {
  $line = $stdin.ReadLine()
  if ($line -eq $null -or $line -eq 'EXIT') { break }
  $id = $null
  try {
    $req = ConvertFrom-Json $line
    $id = $req.id
    $cmd = $conn.CreateCommand()
    $cmd.CommandText = $req.sql
    $cmd.CommandTimeout = [int]$req.timeoutSec
    $r = $cmd.ExecuteReader()
    $cols = New-Object System.Collections.ArrayList
    for ($i = 0; $i -lt $r.FieldCount; $i++) {
      $n = $r.GetName($i); if ([string]::IsNullOrEmpty($n)) { $n = "col$i" }
      [void]$cols.Add($n)
    }
    $rows = New-Object System.Collections.ArrayList
    $truncated = $false
    while ($r.Read()) {
      if ($rows.Count -ge [int]$req.maxRows) { $truncated = $true; break }
      $o = [ordered]@{}
      for ($i = 0; $i -lt $r.FieldCount; $i++) {
        $v = $r.GetValue($i)
        if ($v -is [System.DBNull]) { $v = $null }
        elseif ($v -is [datetime]) { $v = $v.ToString('yyyy-MM-dd HH:mm:ss.fff') }
        elseif ($v -is [datetimeoffset]) { $v = $v.ToString('o') }
        elseif ($v -is [byte[]]) { $v = '<binary ' + $v.Length + ' byte>' }
        elseif ($v -is [decimal] -or $v -is [guid] -or $v -is [timespan]) { $v = $v.ToString() }
        $o[$cols[$i]] = $v
      }
      [void]$rows.Add($o)
    }
    $hasRows = $r.FieldCount -gt 0
    $r.Close()
    Send @{ id = $id; ok = $true; hasRows = $hasRows; rows = $rows; truncated = $truncated; affected = $r.RecordsAffected }
  } catch {
    Send @{ id = $id; ok = $false; error = $_.Exception.Message }
  }
}
$conn.Close()
`;

interface HelperResponse {
  id?: number;
  ok?: boolean;
  ready?: boolean;
  error?: string;
  hasRows?: boolean;
  rows?: Record<string, unknown>[];
  truncated?: boolean;
  affected?: number;
}

export function buildConnectionString(cfg: DbConnectionConfig): string {
  const host = cfg.host || "localhost";
  // Adlandırılmış örnek (PC\SQLEXPRESS) veya LocalDB için port verilmez.
  const server = cfg.port && !host.includes("\\") && !host.startsWith("(") ? `${host},${cfg.port}` : host;
  const esc = (v: string) => (/[;=]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [
    `Server=${esc(server)}`,
    cfg.database ? `Database=${esc(cfg.database)}` : "",
    "Integrated Security=SSPI",
    "Connect Timeout=10",
    `Encrypt=${cfg.encrypt ? "True" : "False"}`,
    `TrustServerCertificate=${cfg.trustServerCertificate ?? true ? "True" : "False"}`,
    "Application Name=wpotomasyon",
  ]
    .filter(Boolean)
    .join(";");
}

export class MsSqlIntegratedAdapter implements DbAdapter {
  private proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
  private pending: { id: number; resolve: (r: HelperResponse) => void; reject: (e: Error) => void }[] = [];
  private nextId = 1;
  private chain: Promise<unknown> = Promise.resolve();
  private readyWaiter: { resolve: (r: HelperResponse) => void } | null = null;
  private stderr = "";

  constructor(private cfg: DbConnectionConfig) {}

  async connect() {
    if (process.platform !== "win32") {
      throw new Error("Parolasız Windows girişi sadece Windows'ta çalışır.");
    }
    const encoded = Buffer.from(HELPER, "utf16le").toString("base64");
    this.proc = Bun.spawn(
      [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-OutputFormat",
        "Text",
        "-EncodedCommand",
        encoded,
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, WPO_MSSQL_CS: buildConnectionString(this.cfg) },
      },
    );
    const ready = new Promise<HelperResponse>((resolve) => (this.readyWaiter = { resolve }));
    void this.readLoop();
    void this.readStderr();
    const first = await Promise.race([
      ready,
      Bun.sleep(30_000).then(() => ({ ready: false, error: "Bağlantı 30 sn içinde açılamadı." }) as HelperResponse),
    ]);
    if (!first.ready) {
      await this.close();
      throw new Error(first.error || this.stderr.trim() || "Bağlantı açılamadı.");
    }
  }

  private async readLoop() {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of this.proc!.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (process.env.WPO_DEBUG) console.error("[mssql-integrated]", line.slice(0, 300));
        if (!line.startsWith("{")) continue;
        let msg: HelperResponse;
        try {
          msg = JSON.parse(line) as HelperResponse;
        } catch {
          continue;
        }
        if (msg.ready !== undefined && this.readyWaiter) {
          this.readyWaiter.resolve(msg);
          this.readyWaiter = null;
          continue;
        }
        const idx = this.pending.findIndex((p) => p.id === msg.id);
        if (idx >= 0) this.pending.splice(idx, 1)[0]!.resolve(msg);
      }
    }
    // Süreç kapandı
    const err = new Error(this.stderr.trim() || "SQL yardımcı süreci kapandı.");
    this.readyWaiter?.resolve({ ready: false, error: err.message });
    for (const p of this.pending.splice(0)) p.reject(err);
    this.proc = null;
  }

  private async readStderr() {
    const decoder = new TextDecoder();
    for await (const chunk of this.proc!.stderr) this.stderr += decoder.decode(chunk);
    if (process.env.WPO_DEBUG && this.stderr) console.error("[mssql-integrated stderr]", this.stderr);
  }

  private send(sql: string, opts: QueryOptions): Promise<HelperResponse> {
    // Tek bağlantı: sorgular sırayla gider.
    const run = () =>
      new Promise<HelperResponse>((resolve, reject) => {
        if (!this.proc) return reject(new Error("Bağlantı açık değil."));
        const id = this.nextId++;
        const timer = setTimeout(
          () => {
            const i = this.pending.findIndex((p) => p.id === id);
            if (i >= 0) this.pending.splice(i, 1);
            reject(new Error("Sorgu zaman aşımına uğradı."));
            // Takılan süreci kapat; bir sonraki connect yeniden açar.
            this.proc?.kill();
          },
          opts.timeoutMs + 15_000,
        );
        this.pending.push({
          id,
          resolve: (r) => (clearTimeout(timer), resolve(r)),
          reject: (e) => (clearTimeout(timer), reject(e)),
        });
        const line = JSON.stringify({
          id,
          sql,
          maxRows: opts.maxRows,
          timeoutSec: Math.max(1, Math.ceil(opts.timeoutMs / 1000)),
        });
        this.proc.stdin.write(line + "\n");
        this.proc.stdin.flush();
      });
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  async close() {
    if (!this.proc) return;
    try {
      this.proc.stdin.write("EXIT\n");
      this.proc.stdin.end();
      await Promise.race([this.proc.exited, Bun.sleep(3000)]);
    } catch {
      // yok say
    }
    this.proc?.kill();
    this.proc = null;
  }

  async ping() {
    const r = await this.send("SELECT 1 AS ok", { maxRows: 1, timeoutMs: 10_000 });
    if (!r.ok) throw new Error(r.error);
  }

  async getSchema() {
    const r = await this.send(
      `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, COLUMN_NAME AS column_name,
              DATA_TYPE AS data_type, IS_NULLABLE AS is_nullable
         FROM INFORMATION_SCHEMA.COLUMNS
        ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
      { maxRows: 100_000, timeoutMs: this.cfg.timeoutSec * 1000 },
    );
    if (!r.ok) throw new Error(r.error);
    return groupColumns((r.rows ?? []) as never);
  }

  async query(sql: string, opts: QueryOptions): Promise<QueryResult> {
    const r = await this.send(sql, opts);
    if (!r.ok) throw new Error(r.error);
    if (r.hasRows) return { rows: r.rows ?? [], truncated: !!r.truncated };
    return { rows: [], truncated: false, affectedRows: r.affected ?? 0 };
  }
}
