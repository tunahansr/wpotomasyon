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
        t.columns.map((c) => `${c.name} ${shortType(c.dataType)}${c.auto ? " oto" : ""}`).join(", ") +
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
  /** Her tablonun tek satırlık şeması (tablo adı → "tablo(kolon tip, ...)"). Büyük şemalarda soruya göre seçilir. */
  lines?: Record<string, string>;
  /** Önbellek biçim sürümü; değişince eski dosyalar yeniden çıkarılır. */
  v?: number;
}

const CACHE_VERSION = 2;

const TR: Record<string, string> = { ç: "c", ğ: "g", ı: "i", İ: "i", ö: "o", ş: "s", ü: "u", â: "a", î: "i", û: "u" };
export function norm(s: string) {
  return s
    .toLocaleLowerCase("tr-TR")
    .replace(/[çğıİöşüâîû]/g, (c) => TR[c] ?? c)
    .replace(/[^a-z0-9]/g, "");
}

const STOP = new Set(["hangi", "nedir", "kadar", "olan", "icin", "gibi", "bana", "bugun", "simdi", "goster", "listele", "getir", "tane", "kac", "nasil", "neler", "veya", "daha", "yaz", "soyle", "var", "mi", "mu", "ile"]);

/** Sorudaki kelimelerin kökleri (ilk 4 harf; Türkçe ekler için kısa tutulur). */
export function stems(question: string): string[] {
  const out = new Set<string>();
  for (const w of question.split(/[^\p{L}\p{N}]+/u)) {
    const n = norm(w);
    if (n.length < 4 || STOP.has(n)) continue;
    out.add(n.slice(0, 4));
  }
  return [...out];
}

/**
 * Büyük şemalarda soruyla ilgili tabloları yerelde seçer.
 * Tablo adında kök geçerse 5 puan, kolon adında geçerse kolon başına 1 puan (en fazla 3).
 */
export function pickTables(lines: Record<string, string>, question: string, max = 12, maxChars = 8000): string[] {
  const st = stems(question);
  if (st.length === 0) return [];
  const scored: { line: string; score: number }[] = [];
  for (const [name, line] of Object.entries(lines)) {
    const n = norm(name);
    let score = 0;
    for (const k of st) {
      if (n.includes(k)) score += 5;
      const cols = line.slice(line.indexOf("(") + 1);
      let c = 0;
      for (const col of cols.split(",")) if (norm(col.trim().split(" ")[0] ?? "").includes(k)) c++;
      score += Math.min(c, 3);
    }
    if (score > 0) scored.push({ line, score });
  }
  scored.sort((a, b) => b.score - a.score || a.line.length - b.line.length);
  const out: string[] = [];
  let size = 0;
  for (const { line } of scored) {
    if (out.length >= max || size + line.length > maxChars) break;
    out.push(line);
    size += line.length;
  }
  return out;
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

  /** Büyük şemalı bağlantılar için soruya uyan tabloların kolonları (mesaja eklenir). */
  hintsFor(question: string): string {
    const parts: string[] = [];
    for (const [name, sc] of this.items) {
      if (sc.full || !sc.lines) continue;
      const picked = pickTables(sc.lines, question);
      if (picked.length) parts.push(`${name} için ilgili olabilecek tablolar:\n${picked.join("\n")}`);
    }
    return parts.join("\n\n");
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
          const item = JSON.parse(readFileSync(f, "utf8")) as CachedSchema;
          if (item.v === CACHE_VERSION && (item.full || item.lines)) {
            this.items.set(d.name.toLowerCase(), item);
            continue;
          }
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
            ? { text: full, full: true, tableCount: tables.length, v: CACHE_VERSION }
            : {
                v: CACHE_VERSION,
                text: tableNamesOnly(tables),
                full: false,
                tableCount: tables.length,
                lines: Object.fromEntries(tables.map((t) => [t.name, compactSchema([t])])),
              };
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
