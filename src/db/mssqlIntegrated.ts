import type { Socket, Subprocess, TCPSocketListener } from "bun";
import { randomBytes } from "node:crypto";
import type { DbConnectionConfig } from "../config/schema";
import { groupColumns, type DbAdapter, type QueryOptions, type QueryResult } from "./types";

/**
 * MSSQL'e parolasız Windows girişi (Integrated Security / SSPI).
 *
 * Node tarafındaki sürücü (tedious) bunu desteklemediği için, Windows'ta her zaman bulunan
 * .NET `System.Data.SqlClient` kullanılır. Arka planda tek bir PowerShell süreci açılır,
 * küçük bir C# sınıfını derleyip çalıştırır; bu sınıf bağlantıyı açık tutar ve sorguları
 * satır satır JSON olarak alıp verir.
 *
 * Giriş, exe'yi çalıştıran Windows hesabıyla yapılır. Bot Windows servisi olarak
 * çalışıyorsa servisin hesabı kullanılır.
 */

// Sorguları çalıştıran küçük C# yardımcı sınıfı. PowerShell Add-Type ile derlenir
// (.NET Framework her Windows'ta var). Hata yönetimi ve JSON tamamen .NET içinde yapılır;
// PowerShell'in hata mekanizması yavaş olduğu için kullanılmaz.
const HELPER_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Data.SqlClient;
using System.Globalization;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Web.Script.Serialization;

public static class WpoSqlHelper {
  public static void Run(string cs, int port, string token) {
    var utf8 = new UTF8Encoding(false);
    var client = new TcpClient();
    client.NoDelay = true;
    client.Connect("127.0.0.1", port);
    var stream = client.GetStream();
    var input = new StreamReader(stream, utf8);
    var output = new StreamWriter(stream, utf8);
    output.AutoFlush = true;
    output.WriteLine(token);
    var json = new JavaScriptSerializer();
    json.MaxJsonLength = int.MaxValue;
    SqlConnection conn;
    try {
      conn = new SqlConnection(cs);
      conn.Open();
      output.WriteLine(json.Serialize(new Dictionary<string, object> { { "ready", true } }));
    } catch (Exception e) {
      output.WriteLine(json.Serialize(new Dictionary<string, object> { { "ready", false }, { "error", e.Message } }));
      return;
    }
    string line;
    while ((line = input.ReadLine()) != null && line != "EXIT") {
      object id = null;
      var res = new Dictionary<string, object>();
      try {
        var req = json.Deserialize<Dictionary<string, object>>(line);
        id = req["id"];
        int maxRows = Convert.ToInt32(req["maxRows"]);
        using (var cmd = conn.CreateCommand()) {
          cmd.CommandText = (string)req["sql"];
          cmd.CommandTimeout = Convert.ToInt32(req["timeoutSec"]);
          using (var r = cmd.ExecuteReader()) {
            var rows = new List<object>();
            bool truncated = false;
            bool hasRows = r.FieldCount > 0;
            if (hasRows) {
              var cols = new string[r.FieldCount];
              for (int i = 0; i < r.FieldCount; i++) {
                var n = r.GetName(i);
                cols[i] = string.IsNullOrEmpty(n) ? "col" + i : n;
              }
              while (r.Read()) {
                if (rows.Count >= maxRows) { truncated = true; break; }
                var o = new Dictionary<string, object>();
                for (int i = 0; i < r.FieldCount; i++) o[cols[i]] = Conv(r.GetValue(i));
                rows.Add(o);
              }
            }
            r.Close();
            res["ok"] = true;
            res["hasRows"] = hasRows;
            res["rows"] = rows;
            res["truncated"] = truncated;
            res["affected"] = r.RecordsAffected;
          }
        }
      } catch (Exception e) {
        res.Clear();
        res["ok"] = false;
        res["error"] = e.Message;
      }
      res["id"] = id;
      res["t"] = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
      output.WriteLine(json.Serialize(res));
    }
    conn.Close();
    client.Close();
  }

  static object Conv(object v) {
    if (v == null || v is DBNull) return null;
    if (v is DateTime) return ((DateTime)v).ToString("yyyy-MM-dd HH:mm:ss.fff", CultureInfo.InvariantCulture);
    if (v is DateTimeOffset) return ((DateTimeOffset)v).ToString("o", CultureInfo.InvariantCulture);
    if (v is byte[]) return "<binary " + ((byte[])v).Length + " byte>";
    if (v is decimal || v is Guid || v is TimeSpan) return Convert.ToString(v, CultureInfo.InvariantCulture);
    if (v is long && Math.Abs((long)v) > 9007199254740991L) return Convert.ToString(v, CultureInfo.InvariantCulture);
    return v;
  }
}
`;

const HELPER_PS = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -ReferencedAssemblies System.Data, System.Web.Extensions -TypeDefinition $env:WPO_HELPER_CS
} catch {
  [Console]::Error.WriteLine('Yardımcı derlenemedi: ' + $_.Exception.Message)
  exit 1
}
[WpoSqlHelper]::Run($env:WPO_MSSQL_CS, [int]$env:WPO_PORT, $env:WPO_TOKEN)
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
  // Bun'ın Windows'taki süreç boruları (stdin/stdout) bazı cevapları geç teslim ettiği için
  // yardımcı süreçle haberleşme 127.0.0.1 üzerinde rastgele bir port + tek kullanımlık
  // anahtar ile yapılır. Dışarıdan erişilemez.
  private proc: Subprocess<"ignore", "ignore", "pipe"> | null = null;
  private listener: TCPSocketListener<undefined> | null = null;
  private sock: Socket<undefined> | null = null;
  private pending: { id: number; resolve: (r: HelperResponse) => void; reject: (e: Error) => void }[] = [];
  private nextId = 1;
  private chain: Promise<unknown> = Promise.resolve();
  private readyWaiter: { resolve: (r: HelperResponse) => void } | null = null;
  private stderr = "";
  private outQueue = "";

  constructor(private cfg: DbConnectionConfig) {}

  async connect() {
    if (process.platform !== "win32") {
      throw new Error("Parolasız Windows girişi sadece Windows'ta çalışır.");
    }
    const token = randomBytes(24).toString("hex");
    let buf = "";
    let authed = false;
    const decoder = new TextDecoder();
    const ready = new Promise<HelperResponse>((resolve) => (this.readyWaiter = { resolve }));

    this.listener = Bun.listen<undefined>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open: (socket) => {
          if (this.sock) socket.end(); // sadece tek bağlantı
        },
        data: (socket, data) => {
          buf += decoder.decode(data, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!authed) {
              if (line !== token) {
                socket.end();
                return;
              }
              authed = true;
              this.sock = socket;
              this.listener?.stop();
              continue;
            }
            this.onLine(line);
          }
        },
        drain: (socket) => this.flushOut(socket),
        close: (socket) => {
          if (socket === this.sock) this.onClosed();
        },
      },
    });

    const encoded = Buffer.from(HELPER_PS, "utf16le").toString("base64");
    this.proc = Bun.spawn(
      ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        windowsHide: true,
        env: {
          ...process.env,
          WPO_MSSQL_CS: buildConnectionString(this.cfg),
          WPO_HELPER_CS: HELPER_CS,
          WPO_PORT: String(this.listener.port),
          WPO_TOKEN: token,
        },
      },
    );
    void this.readStderr();
    void this.proc.exited.then(() => {
      // Süreç bağlanmadan öldüyse bekleyeni bırak
      this.readyWaiter?.resolve({ ready: false, error: this.stderr.trim() || "SQL yardımcı süreci kapandı." });
      this.readyWaiter = null;
    });

    const first = await Promise.race([
      ready,
      Bun.sleep(40_000).then(() => ({ ready: false, error: "Bağlantı 40 sn içinde açılamadı." }) as HelperResponse),
    ]);
    if (!first.ready) {
      await this.close();
      throw new Error(first.error || this.stderr.trim() || "Bağlantı açılamadı.");
    }
  }

  private onLine(line: string) {
    if (process.env.WPO_DEBUG) console.error("[mssql-integrated] recv", Date.now(), line.slice(0, 300));
    if (!line.startsWith("{")) return;
    let msg: HelperResponse;
    try {
      msg = JSON.parse(line) as HelperResponse;
    } catch {
      return;
    }
    if (msg.ready !== undefined && this.readyWaiter) {
      this.readyWaiter.resolve(msg);
      this.readyWaiter = null;
      return;
    }
    const idx = this.pending.findIndex((p) => p.id === msg.id);
    if (idx >= 0) this.pending.splice(idx, 1)[0]!.resolve(msg);
  }

  private onClosed() {
    const err = new Error(this.stderr.trim() || "SQL yardımcı süreci kapandı.");
    this.readyWaiter?.resolve({ ready: false, error: err.message });
    this.readyWaiter = null;
    for (const p of this.pending.splice(0)) p.reject(err);
    this.sock = null;
  }

  private flushOut(socket: Socket<undefined>) {
    while (this.outQueue.length > 0) {
      const bytes = Buffer.from(this.outQueue, "utf8");
      const written = socket.write(bytes);
      if (written <= 0) return;
      this.outQueue = bytes.subarray(written).toString("utf8");
    }
  }

  private write(line: string) {
    if (!this.sock) throw new Error("Bağlantı açık değil.");
    this.outQueue += line + "\n";
    this.flushOut(this.sock);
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
        if (!this.sock) return reject(new Error("Bağlantı açık değil."));
        const id = this.nextId++;
        const timer = setTimeout(
          () => {
            const i = this.pending.findIndex((p) => p.id === id);
            if (i >= 0) this.pending.splice(i, 1);
            reject(new Error("Sorgu zaman aşımına uğradı."));
            // Takılan yardımcıyı kapat; bağlantı yeniden kurulmalı.
            void this.close();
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
        if (process.env.WPO_DEBUG) console.error("[mssql-integrated] send", Date.now(), line.slice(0, 200));
        this.write(line);
      });
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  async close() {
    try {
      if (this.sock) {
        this.write("EXIT");
        this.sock.end();
      }
      if (this.proc) await Promise.race([this.proc.exited, Bun.sleep(3000)]);
    } catch {
      // yok say
    }
    this.proc?.kill();
    this.proc = null;
    this.sock = null;
    this.listener?.stop(true);
    this.listener = null;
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
