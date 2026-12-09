import type { Subprocess } from "bun";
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
using System.Text;
using System.Web.Script.Serialization;

public static class WpoSqlHelper {
  public static void Run(string cs) {
    var utf8 = new UTF8Encoding(false);
    var input = new StreamReader(Console.OpenStandardInput(), utf8);
    var output = new StreamWriter(Console.OpenStandardOutput(), utf8);
    output.AutoFlush = true;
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
  [Console]::Out.WriteLine('{"ready":false,"error":"Yardımcı derlenemedi"}')
  exit 1
}
[WpoSqlHelper]::Run($env:WPO_MSSQL_CS)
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
  /**
   * Bun'ın Windows'taki boru okuyucusu, olay döngüsü boştayken gelen veriyi bir sonraki
   * uyanışa kadar bekletebiliyor (CI'da 25 sn gecikme gözlendi). Bekleyen istek varken
   * döngüyü kısa aralıklarla uyandırarak cevabın hemen okunmasını sağlıyoruz.
   */
  private wake: ReturnType<typeof setInterval> | null = null;

  private updateWake() {
    if (this.pending.length > 0 && !this.wake) this.wake = setInterval(() => {}, 10);
    if (this.pending.length === 0 && this.wake) {
      clearInterval(this.wake);
      this.wake = null;
    }
  }

  constructor(private cfg: DbConnectionConfig) {}

  async connect() {
    if (process.platform !== "win32") {
      throw new Error("Parolasız Windows girişi sadece Windows'ta çalışır.");
    }
    const encoded = Buffer.from(HELPER_PS, "utf16le").toString("base64");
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
        env: { ...process.env, WPO_MSSQL_CS: buildConnectionString(this.cfg), WPO_HELPER_CS: HELPER_CS },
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
        if (process.env.WPO_DEBUG) console.error("[mssql-integrated] recv", Date.now(), line.slice(0, 300));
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
        this.updateWake();
      }
    }
    // Süreç kapandı
    const err = new Error(this.stderr.trim() || "SQL yardımcı süreci kapandı.");
    this.readyWaiter?.resolve({ ready: false, error: err.message });
    for (const p of this.pending.splice(0)) p.reject(err);
    this.updateWake();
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
            this.updateWake();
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
        this.updateWake();
        const line = JSON.stringify({
          id,
          sql,
          maxRows: opts.maxRows,
          timeoutSec: Math.max(1, Math.ceil(opts.timeoutMs / 1000)),
        });
        if (process.env.WPO_DEBUG) console.error("[mssql-integrated] send", Date.now(), line.slice(0, 200));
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
