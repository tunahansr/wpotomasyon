export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
}

export interface TableInfo {
  schema?: string;
  name: string;
  columns: ColumnInfo[];
}

export interface QueryResult {
  rows: Record<string, unknown>[];
  /** Satır limiti nedeniyle kesildi mi? */
  truncated: boolean;
  /** INSERT/UPDATE/DELETE için etkilenen satır sayısı. */
  affectedRows?: number;
}

export interface QueryOptions {
  maxRows: number;
  timeoutMs: number;
}

/** Her veritabanı tipi bu arayüzü uygular. */
export interface DbAdapter {
  connect(): Promise<void>;
  close(): Promise<void>;
  /** Basit bir sorguyla bağlantıyı doğrular. */
  ping(): Promise<void>;
  getSchema(): Promise<TableInfo[]>;
  query(sql: string, opts: QueryOptions): Promise<QueryResult>;
}

export function limitRows(rows: Record<string, unknown>[], maxRows: number): QueryResult {
  return rows.length > maxRows
    ? { rows: rows.slice(0, maxRows), truncated: true }
    : { rows, truncated: false };
}

/** information_schema sonuçlarını tablo listesine çevirir. */
export function groupColumns(
  rows: { table_schema?: string; table_name: string; column_name: string; data_type: string; is_nullable: string }[],
): TableInfo[] {
  const map = new Map<string, TableInfo>();
  for (const r of rows) {
    const key = `${r.table_schema ?? ""}.${r.table_name}`;
    let t = map.get(key);
    if (!t) {
      t = { schema: r.table_schema, name: r.table_name, columns: [] };
      map.set(key, t);
    }
    t.columns.push({ name: r.column_name, dataType: r.data_type, nullable: r.is_nullable === "YES" });
  }
  return [...map.values()];
}
