export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  /** Değeri veritabanı üretir (IDENTITY, auto_increment, hesaplanan kolon). INSERT/UPDATE'te yazılamaz. */
  auto?: boolean;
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
  rows: { table_schema?: string; table_name: string; column_name: string; data_type: string; is_nullable: string; is_auto?: string | number }[],
): TableInfo[] {
  const map = new Map<string, TableInfo>();
  for (const r of rows) {
    const key = `${r.table_schema ?? ""}.${r.table_name}`;
    let t = map.get(key);
    if (!t) {
      t = { schema: r.table_schema, name: r.table_name, columns: [] };
      map.set(key, t);
    }
    const auto = r.is_auto === "YES" || r.is_auto === 1;
    t.columns.push({ name: r.column_name, dataType: r.data_type, nullable: r.is_nullable === "YES", ...(auto ? { auto } : {}) });
  }
  return [...map.values()];
}

/** MSSQL şema sorgusu: IDENTITY, hesaplanan ve rowversion kolonları "is_auto" olarak işaretlenir. */
export const MSSQL_SCHEMA_SQL = `SELECT c.TABLE_SCHEMA AS table_schema, c.TABLE_NAME AS table_name, c.COLUMN_NAME AS column_name,
        c.DATA_TYPE AS data_type, c.IS_NULLABLE AS is_nullable,
        CASE WHEN COLUMNPROPERTY(OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'IsIdentity') = 1
               OR COLUMNPROPERTY(OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'IsComputed') = 1
               OR c.DATA_TYPE IN ('timestamp', 'rowversion')
             THEN 'YES' ELSE 'NO' END AS is_auto
   FROM INFORMATION_SCHEMA.COLUMNS c
  ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`;
