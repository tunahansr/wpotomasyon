import sql from "mssql";
import type { DbConnectionConfig } from "../config/schema";
import { groupColumns, limitRows, type DbAdapter, type QueryOptions, type QueryResult } from "./types";

export class MsSqlAdapter implements DbAdapter {
  private pool: sql.ConnectionPool | null = null;

  constructor(
    private cfg: DbConnectionConfig,
    private password: string | null,
  ) {}

  async connect() {
    const windows = this.cfg.authType === "windows";
    this.pool = new sql.ConnectionPool({
      server: this.cfg.host ?? "localhost",
      port: this.cfg.port,
      database: this.cfg.database,
      ...(windows
        ? {
            authentication: {
              type: "ntlm",
              options: {
                domain: this.cfg.domain ?? "",
                userName: this.cfg.user ?? "",
                password: this.password ?? "",
              },
            },
          }
        : { user: this.cfg.user, password: this.password ?? undefined }),
      connectionTimeout: 10_000,
      requestTimeout: this.cfg.timeoutSec * 1000,
      pool: { max: 4, min: 0 },
      options: {
        encrypt: this.cfg.encrypt ?? false,
        trustServerCertificate: this.cfg.trustServerCertificate ?? true,
      },
    });
    await this.pool.connect();
  }

  private get p() {
    if (!this.pool) throw new Error("Bağlantı açılmadı.");
    return this.pool;
  }

  async close() {
    await this.pool?.close();
    this.pool = null;
  }

  async ping() {
    await this.p.request().query("SELECT 1 AS ok");
  }

  async getSchema() {
    const r = await this.p.request().query(
      `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, COLUMN_NAME AS column_name,
              DATA_TYPE AS data_type, IS_NULLABLE AS is_nullable
         FROM INFORMATION_SCHEMA.COLUMNS
        ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
    );
    return groupColumns(r.recordset as never);
  }

  async query(text: string, opts: QueryOptions): Promise<QueryResult> {
    const req = this.p.request();
    (req as unknown as { timeout: number }).timeout = opts.timeoutMs;
    const r = await req.query(text);
    if (r.recordset) return limitRows(r.recordset as Record<string, unknown>[], opts.maxRows);
    return { rows: [], truncated: false, affectedRows: r.rowsAffected.reduce((a, b) => a + b, 0) };
  }
}
