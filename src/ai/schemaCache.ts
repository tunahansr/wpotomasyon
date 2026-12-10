import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DbManager } from "../db/manager";
import type { TableInfo } from "../db/types";
import { log } from "../util/logger";
import { paths } from "../util/paths";

/** Bu boyutun üstündeki şemalar sistem mesajına sadece tablo adlarıyla girer. */
export const MAX_FULL_SCHEMA_CHARS = 60_000;
const MAX_AGE_MS = 24 * 60 * 60_000;

/** "varchar(50)" → "varchar". Kısa tip adları token tasarrufu sağlar. */
function shortType(t: string) {
  return t.toLowerCase().split(/[\s(]/)[0] ?? t;
}

/** Tabloları tek satırda yazar: `dbo.siparis(id int, musteri nvarchar, ...)` */
export function compactSchema(tables: TableInfo[]): string {
  return [...tables]
    .sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`))
    .map(
      (t) =>
        `${t.schema && t.schema !== "dbo" && t.schema !== "public" && t.schema !== "main" ? t.schema + "." : ""}${t.name}(` +
        t.columns.map((c) => `${c.name} ${shortType(c.dataType)}`).join(", ") +
        ")",
    )
    .join("\n");
}

export function tableNamesOnly(tables: TableInfo[]): string {
  return tables.map((t) => t.name).sort().join(", ");
}

export interface CachedSchema {
  /** Sistem mesajına giren metin. */
  text: string;
  /** Tam şema mı, yoksa sadece tablo adları mı? */
  full: boolean;
  tableCount: number;
}

/**
 * Veritabanı şemalarını bir kez çıkarıp diske kaydeder (onbellek/sema-<ad>.txt).
 * Claude her soruda şemayı hazır bulur; get_schema turlarına gerek kalmaz.
 */
export class SchemaCache {
  private items = new Map<string, CachedSchema>();

  constructor(private dbs: DbManager) {}

  get(name: string) {
    return this.items.get(name.toLowerCase());
  }

  all() {
    return this.items;
  }

  private file(name: string) {
    return join(paths.cacheDir, `sema-${name.toLowerCase().replace(/[^a-z0-9_-]/g, "_")}.json`);
  }

  /** Diskteki önbelleği yükler; yoksa veya eskiyse (ya da force) veritabanından yeniden çıkarır. */
  async load(force = false) {
    for (const d of this.dbs.describe()) {
      const f = this.file(d.name);
      if (!force && existsSync(f) && Date.now() - statSync(f).mtimeMs < MAX_AGE_MS) {
        try {
          this.items.set(d.name.toLowerCase(), JSON.parse(readFileSync(f, "utf8")) as CachedSchema);
          continue;
        } catch {
          /* bozuksa yeniden çıkar */
        }
      }
      if (!d.connected) continue;
      try {
        const tables = await this.dbs.schema(d.name);
        const full = compactSchema(tables);
        const item: CachedSchema =
          full.length <= MAX_FULL_SCHEMA_CHARS
            ? { text: full, full: true, tableCount: tables.length }
            : { text: tableNamesOnly(tables), full: false, tableCount: tables.length };
        this.items.set(d.name.toLowerCase(), item);
        mkdirSync(paths.cacheDir, { recursive: true });
        writeFileSync(f, JSON.stringify(item));
        log.info(`Şema önbelleğe alındı: ${d.name} (${tables.length} tablo, ${item.full ? "tam" : "sadece tablo adları"}, ${item.text.length} karakter)`);
      } catch (e) {
        log.warn(`Şema alınamadı: ${d.name}`, { error: (e as Error).message });
      }
    }
  }
}
