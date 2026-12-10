import mysql from "mysql2/promise";
import type { DbConnectionConfig } from "../config/schema";
import { groupColumns, limitRows, type DbAdapter, type QueryOptions, type QueryResult } from "./types";

export class MySqlAdapter implements DbAdapter {
  private pool: mysql.Pool | null = null;

  constructor(
    private cfg: DbConnectionConfig,
    private password: string | null,
  ) {}

  async connect() {
    this.pool = mysql.createPool({
      host: this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.user,
      password: this.password ?? undefined,
      database: this.cfg.database,
      connectionLimit: 4,
      dateStrings: true,
      multipleStatements: false,
      connectTimeout: 10_000,
    });
  }

  private get p() {
    if (!this.pool) throw new Error("Bağlantı açılmadı.");
    return this.pool;
  }

  async close() {
    await this.pool?.end();
    this.pool = null;
  }

  async ping() {
    await this.p.query("SELECT 1");
  }

  async getSchema() {
    const [rows] = await this.p.query(
      `SELECT table_name AS table_name, column_name AS column_name, data_type AS data_type, is_nullable AS is_nullable,
              CASE WHEN extra LIKE '%auto_increment%' OR extra LIKE '%GENERATED%' THEN 'YES' ELSE 'NO' END AS is_auto
         FROM information_schema.columns
        WHERE table_schema = DATABASE()
        ORDER BY table_name, ordinal_position`,
    );
    return groupColumns(rows as never);
  }

  async query(sql: string, opts: QueryOptions): Promise<QueryResult> {
    const [res] = await this.p.query({ sql, timeout: opts.timeoutMs });
    if (Array.isArray(res)) return limitRows(res as Record<string, unknown>[], opts.maxRows);
    return { rows: [], truncated: false, affectedRows: (res as mysql.ResultSetHeader).affectedRows };
  }
}
