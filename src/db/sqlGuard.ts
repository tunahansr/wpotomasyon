import { Parser } from "node-sql-parser";
import type { DbConnectionConfig, DbPermissions, DbType } from "../config/schema";

/**
 * Claude'un yazdığı SQL'i çalıştırmadan önce denetler.
 * Kural: emin olamıyorsak reddet (ayrıştırılamayan SQL de reddedilir).
 */

const DIALECT: Record<DbType, string> = {
  mssql: "TransactSQL",
  mysql: "MySQL",
  postgres: "PostgresQL",
  sqlite: "Sqlite",
};

const OP_TO_PERMISSION: Record<string, keyof DbPermissions> = {
  select: "read",
  insert: "insert",
  update: "update",
  delete: "delete",
};

export type StatementKind = "select" | "insert" | "update" | "delete";

export type GuardResult =
  | { ok: true; kind: StatementKind; tables: string[]; isWrite: boolean }
  | { ok: false; reason: string };

const parser = new Parser();

function lastPart(name: string) {
  const parts = name.split(".");
  return parts[parts.length - 1]!.replace(/[\[\]"`]/g, "").toLowerCase();
}

function splitHidden(h: string): { table: string | null; column: string } {
  const parts = h.toLowerCase().split(".");
  if (parts.length === 1) return { table: null, column: parts[0]! };
  return { table: parts[parts.length - 2]!, column: parts[parts.length - 1]! };
}

function cteNames(ast: unknown): Set<string> {
  const out = new Set<string>();
  const withList = (ast as { with?: { name?: { value?: string } | string }[] | null }).with;
  if (Array.isArray(withList)) {
    for (const w of withList) {
      const n = typeof w.name === "string" ? w.name : w.name?.value;
      if (n) out.add(n.toLowerCase());
    }
  }
  return out;
}

export function checkSql(sql: string, cfg: Pick<DbConnectionConfig, "type" | "permissions" | "allowedTables" | "hiddenColumns">): GuardResult {
  const database = DIALECT[cfg.type];
  let ast;
  try {
    ast = parser.astify(sql, { database });
  } catch (e) {
    return { ok: false, reason: `SQL ayrıştırılamadı: ${(e as Error).message.split("\n")[0]}` };
  }
  const list = Array.isArray(ast) ? ast : [ast];
  if (list.length !== 1) return { ok: false, reason: "Tek seferde sadece bir SQL komutu çalıştırılabilir." };
  const stmt = list[0] as { type: string; where?: unknown };
  const kind = stmt.type?.toLowerCase();
  if (!(kind in OP_TO_PERMISSION)) {
    return { ok: false, reason: `"${stmt.type}" komutu yasak. Sadece SELECT, INSERT, UPDATE, DELETE.` };
  }

  // UPDATE / DELETE: WHERE şartı zorunlu
  if ((kind === "update" || kind === "delete") && !stmt.where) {
    return { ok: false, reason: `${kind.toUpperCase()} için WHERE şartı zorunlu.` };
  }

  let tableRefs: string[];
  let columnRefs: string[];
  try {
    tableRefs = parser.tableList(sql, { database });
    columnRefs = parser.columnList(sql, { database });
  } catch (e) {
    return { ok: false, reason: `SQL çözümlenemedi: ${(e as Error).message.split("\n")[0]}` };
  }

  const ctes = cteNames(stmt);
  const tables = new Set<string>();
  for (const ref of tableRefs) {
    const [op, , table] = ref.split("::") as [string, string, string];
    const perm = OP_TO_PERMISSION[op.toLowerCase()];
    if (!perm) return { ok: false, reason: `"${op}" işlemi yasak.` };
    if (!cfg.permissions[perm]) {
      return { ok: false, reason: `Bu bağlantıda ${perm === "read" ? "okuma" : perm === "insert" ? "ekleme" : perm === "update" ? "güncelleme" : "silme"} yetkisi kapalı.` };
    }
    const t = lastPart(table);
    if (!ctes.has(t)) tables.add(t);
  }

  if (cfg.allowedTables.length > 0) {
    const allowed = new Set(cfg.allowedTables.map(lastPart));
    for (const t of tables) {
      if (!allowed.has(t)) return { ok: false, reason: `"${t}" tablosuna erişim izni yok.` };
    }
  }

  if (cfg.hiddenColumns.length > 0) {
    const hidden = cfg.hiddenColumns.map(splitHidden);
    const relevant = hidden.filter((h) => h.table === null || tables.has(h.table));
    for (const ref of columnRefs) {
      const [, tbl, col] = ref.split("::") as [string, string, string];
      if (col === "(.*)") {
        if (relevant.length > 0) {
          return { ok: false, reason: "Bu tablolarda gizli kolon var. SELECT * yerine kolonları tek tek yaz." };
        }
        continue;
      }
      const c = col.toLowerCase();
      const t = tbl && tbl !== "null" ? lastPart(tbl) : null;
      for (const h of relevant) {
        if (h.column === c && (h.table === null || t === null || h.table === t)) {
          return { ok: false, reason: `"${col}" kolonu gizli.` };
        }
      }
    }
  }

  return { ok: true, kind: kind as StatementKind, tables: [...tables], isWrite: kind !== "select" };
}

/** Savunma katmanı: sonuçta gizli kolon adıyla eşleşen alanları siler. */
export function stripHiddenColumns(rows: Record<string, unknown>[], hiddenColumns: string[]) {
  if (hiddenColumns.length === 0) return rows;
  const cols = new Set(hiddenColumns.map((h) => splitHidden(h).column));
  return rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !cols.has(k.toLowerCase()))));
}

/** INSERT/UPDATE'in yazdığı kolonlar (tablo adı küçük harf, şema öneki olmadan). */
export function writeColumns(sql: string, type: DbType): { table: string; column: string }[] {
  const database = DIALECT[type];
  try {
    return parser
      .columnList(sql, { database })
      .map((ref) => ref.split("::") as [string, string, string])
      .filter(([op, tbl, col]) => (op === "insert" || op === "update") && col !== "(.*)" && tbl && tbl !== "null")
      .map(([, tbl, col]) => ({ table: lastPart(tbl), column: col.replace(/[\[\]"`]/g, "").toLowerCase() }));
  } catch {
    return [];
  }
}
