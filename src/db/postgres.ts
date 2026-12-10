import pg from "pg";
import type { DbConnectionConfig } from "../config/schema";
import { groupColumns, limitRows, type DbAdapter, type QueryOptions, type QueryResult } from "./types";

export class PostgresAdapter implements DbAdapter {
  private pool: pg.Pool | null = null;

  constructor(
    private cfg: DbConnectionConfig,
    private password: string | null,
  ) {}

  async connect() {
    this.pool = new pg.Pool({
      host: this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.user,
      password: this.password ?? undefined,
      database: this.cfg.database,
      max: 4,
      connectionTimeoutMillis: 10_000,
      statement_timeout: this.cfg.timeoutSec * 1000,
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
    const r = await this.p.query(
      `SELECT table_schema, table_name, column_name, data_type, is_nullable,
              CASE WHEN is_identity = 'YES' OR is_generated = 'ALWAYS' OR column_default LIKE 'nextval(%' THEN 'YES' ELSE 'NO' END AS is_auto
         FROM information_schema.columns
        WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
        ORDER BY table_schema, table_name, ordinal_position`,
    );
    return groupColumns(r.rows);
  }

  async query(sql: string, opts: QueryOptions): Promise<QueryResult> {
    const client = await this.p.connect();
    try {
      await client.query(`SET statement_timeout = ${Math.max(1000, Math.floor(opts.timeoutMs))}`);
      const r = await client.query(sql);
      if (r.command === "SELECT" || r.fields.length > 0) return limitRows(r.rows, opts.maxRows);
      return { rows: [], truncated: false, affectedRows: r.rowCount ?? 0 };
    } finally {
      client.release();
    }
  }
}
