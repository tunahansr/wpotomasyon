import type { ConfigStore } from "../config/store";
import type { DbConnectionConfig } from "../config/schema";
import { log } from "../util/logger";
import { MsSqlAdapter } from "./mssql";
import { MsSqlIntegratedAdapter } from "./mssqlIntegrated";
import { MySqlAdapter } from "./mysql";
import { PostgresAdapter } from "./postgres";
import { checkSql, stripHiddenColumns, writeColumns } from "./sqlGuard";
import { SqliteAdapter } from "./sqlite";
import type { DbAdapter, QueryResult, TableInfo } from "./types";

export function createAdapter(cfg: DbConnectionConfig, password: string | null): DbAdapter {
  switch (cfg.type) {
    case "mysql":
      return new MySqlAdapter(cfg, password);
    case "mssql":
      return cfg.authType === "integrated" ? new MsSqlIntegratedAdapter(cfg) : new MsSqlAdapter(cfg, password);
    case "postgres":
      return new PostgresAdapter(cfg, password);
    case "sqlite":
      return new SqliteAdapter(cfg);
  }
}

export type ExecuteOutcome =
  | { ok: true; result: QueryResult }
  | { ok: false; reason: string };

interface Live {
  cfg: DbConnectionConfig;
  adapter: DbAdapter;
  connected: boolean;
  lastError?: string;
}

/** Tüm veritabanı bağlantılarını yönetir. Bir bağlantı koparsa diğerleri çalışmaya devam eder. */
export class DbManager {
  private live = new Map<string, Live>();

  constructor(private store: ConfigStore) {}

  async connectAll() {
    for (const cfg of this.store.data.databases) {
      const adapter = createAdapter(cfg, this.store.open(cfg.passwordEnc));
      const entry: Live = { cfg, adapter, connected: false };
      this.live.set(cfg.name.toLowerCase(), entry);
      try {
        await adapter.connect();
        await adapter.ping();
        entry.connected = true;
        log.info(`Veritabanı bağlandı: ${cfg.name} (${cfg.type})`);
      } catch (e) {
        entry.lastError = (e as Error).message;
        log.error(`Veritabanı bağlanamadı: ${cfg.name}`, { error: entry.lastError });
      }
    }
  }

  async closeAll() {
    await Promise.allSettled([...this.live.values()].map((l) => l.adapter.close()));
    this.live.clear();
  }

  status() {
    return [...this.live.values()].map((l) => ({
      name: l.cfg.name,
      type: l.cfg.type,
      connected: l.connected,
      error: l.lastError,
    }));
  }

  /** Gizli kolonlar çıkarılmış şema. Claude'a verilecek olan budur. */
  async schema(name: string): Promise<TableInfo[]> {
    const l = this.get(name);
    const all = await l.adapter.getSchema();
    const allowed = l.cfg.allowedTables.map((t) => t.toLowerCase().split(".").pop()!);
    const hidden = l.cfg.hiddenColumns.map((h) => h.toLowerCase());
    return all
      .filter((t) => allowed.length === 0 || allowed.includes(t.name.toLowerCase()))
      .map((t) => ({
        ...t,
        columns: t.columns.filter(
          (c) => !hidden.includes(c.name.toLowerCase()) && !hidden.includes(`${t.name}.${c.name}`.toLowerCase()),
        ),
      }));
  }

  /** SQL'i çalıştırmadan denetler (yazma mı, izinli mi). */
  check(name: string, sql: string) {
    const l = this.live.get(name.toLowerCase());
    if (!l) return { ok: false as const, reason: `"${name}" adında bağlantı yok.` };
    return checkSql(sql, l.cfg);
  }

  /** Yazma komutu, değeri veritabanının ürettiği (IDENTITY vb.) bir kolona değer veriyorsa o kolonları döner. */
  async autoColumnViolations(name: string, sql: string): Promise<string[]> {
    const l = this.get(name);
    const cols = writeColumns(sql, l.cfg.type);
    if (cols.length === 0) return [];
    const tables = new Set(cols.map((c) => c.table));
    const schema = (await l.adapter.getSchema()).filter((t) => tables.has(t.name.toLowerCase()));
    const auto = new Set(schema.flatMap((t) => t.columns.filter((c) => c.auto).map((c) => `${t.name.toLowerCase()}.${c.name.toLowerCase()}`)));
    return cols.filter((c) => auto.has(`${c.table}.${c.column}`)).map((c) => c.column);
  }

  /** Claude'a gösterilecek bağlantı listesi. */
  describe() {
    return [...this.live.values()].map((l) => ({
      name: l.cfg.name,
      type: l.cfg.type,
      connected: l.connected,
      permissions: l.cfg.permissions,
      maxRows: l.cfg.maxRows,
    }));
  }

  /**
   * SQL'i denetler ve çalıştırır.
   * Yazma işlemleri için `confirmed` true olmalı (WhatsApp'ta "ONAY" alındıktan sonra).
   */
  async execute(name: string, sql: string, ctx: { by: string; confirmed?: boolean }): Promise<ExecuteOutcome> {
    const l = this.live.get(name.toLowerCase());
    if (!l) return { ok: false, reason: `"${name}" adında bağlantı yok.` };
    if (!l.connected) return { ok: false, reason: `"${name}" bağlantısı şu an kopuk.` };

    const guard = checkSql(sql, l.cfg);
    if (!guard.ok) {
      log.audit("SQL reddedildi", { db: name, by: ctx.by, sql, reason: guard.reason });
      return guard;
    }
    if (guard.isWrite && !ctx.confirmed) {
      return { ok: false, reason: "Yazma işlemi için kullanıcı onayı gerekli." };
    }

    const started = Date.now();
    try {
      const result = await l.adapter.query(sql, {
        maxRows: l.cfg.maxRows,
        timeoutMs: l.cfg.timeoutSec * 1000,
      });
      result.rows = stripHiddenColumns(result.rows, l.cfg.hiddenColumns);
      log.audit("SQL çalıştı", {
        db: name,
        by: ctx.by,
        kind: guard.kind,
        sql,
        rows: result.rows.length,
        affected: result.affectedRows,
        ms: Date.now() - started,
      });
      return { ok: true, result };
    } catch (e) {
      const reason = (e as Error).message;
      log.audit("SQL hata verdi", { db: name, by: ctx.by, sql, error: reason });
      return { ok: false, reason: `Veritabanı hatası: ${reason}` };
    }
  }

  private get(name: string): Live {
    const l = this.live.get(name.toLowerCase());
    if (!l) throw new Error(`"${name}" adında bağlantı yok.`);
    return l;
  }
}

/** Ayar menüsünden "Bağlantıyı test et" için. */
export async function testConnection(cfg: DbConnectionConfig, password: string | null) {
  const a = createAdapter(cfg, password);
  const started = Date.now();
  try {
    await a.connect();
    await a.ping();
    const schema = await a.getSchema();
    return { ok: true as const, ms: Date.now() - started, tableCount: schema.length };
  } catch (e) {
    return { ok: false as const, error: (e as Error).message };
  } finally {
    await a.close().catch(() => {});
  }
}
