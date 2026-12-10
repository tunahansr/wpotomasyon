import { describe, expect, test } from "bun:test";
import { MsSqlAdapter } from "../src/db/mssql";
import type { DbConnectionConfig } from "../src/config/schema";

const base: DbConnectionConfig = {
  id: "1", name: "muhasebe", type: "mssql", host: "127.0.0.1", port: 1, database: "LOGO",
  permissions: { read: true, insert: false, update: false, delete: false },
  allowedTables: [], hiddenColumns: [], maxRows: 10, timeoutSec: 2,
};

describe("MSSQL kimlik doğrulama ayarı", () => {
  for (const auth of [
    { authType: "sql" as const, user: "sa" },
    { authType: "windows" as const, domain: "SIRKET", user: "ahmet" },
  ]) {
    test(`${auth.authType}: ayar kabul edilir, sadece bağlantı hatası alınır`, async () => {
      const a = new MsSqlAdapter({ ...base, ...auth }, "parola");
      const err = await a.connect().then(() => null, (e: Error) => e);
      expect(err).not.toBeNull();
      // Yapılandırma hatası değil, ağ hatası olmalı
      expect(String((err as { code?: string }).code)).toMatch(/ESOCKET|ETIMEOUT/);
      await a.close().catch(() => {});
    }, 15_000);
  }
});
