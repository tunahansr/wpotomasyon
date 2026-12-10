import { Database } from "bun:sqlite";
import type { DbConnectionConfig } from "../config/schema";
import { limitRows, type DbAdapter, type QueryOptions, type QueryResult, type TableInfo } from "./types";

export class SqliteAdapter implements DbAdapter {
  private db: Database | null = null;

  constructor(private cfg: DbConnectionConfig) {}

  async connect() {
    if (!this.cfg.filePath) throw new Error("SQLite dosya yolu girilmemiş.");
    const p = this.cfg.permissions;
    const readonly = !(p.insert || p.update || p.delete);
    this.db = new Database(this.cfg.filePath, readonly ? { readonly: true } : { readwrite: true });
    this.db.exec(`PRAGMA busy_timeout = ${this.cfg.timeoutSec * 1000}`);
  }

  private get d() {
    if (!this.db) throw new Error("Bağlantı açılmadı.");
    return this.db;
  }

  async close() {
    this.db?.close();
    this.db = null;
  }

  async ping() {
    this.d.query("SELECT 1").get();
  }

  async getSchema(): Promise<TableInfo[]> {
    const tables = this.d
      .query("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[];
    return tables.map((t) => {
      const cols = this.d.query(`PRAGMA table_info("${t.name.replace(/"/g, '""')}")`).all() as {
        name: string;
        type: string;
        notnull: number;
        pk: number;
      }[];
      const pkCount = cols.filter((c) => c.pk > 0).length;
      return {
        name: t.name,
        // INTEGER PRIMARY KEY, SQLite'ta otomatik artan rowid'dir.
        columns: cols.map((c) => ({
          name: c.name,
          dataType: c.type,
          nullable: c.notnull === 0,
          ...(c.pk === 1 && pkCount === 1 && c.type.toUpperCase() === "INTEGER" ? { auto: true } : {}),
        })),
      };
    });
  }

  async query(sql: string, opts: QueryOptions): Promise<QueryResult> {
    const stmt = this.d.query(sql);
    if (/^\s*select\b|^\s*with\b/i.test(sql)) {
      return limitRows(stmt.all() as Record<string, unknown>[], opts.maxRows);
    }
    const r = stmt.run();
    return { rows: [], truncated: false, affectedRows: r.changes };
  }
}
