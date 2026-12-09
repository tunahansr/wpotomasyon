import { describe, expect, test } from "bun:test";
import { buildConnectionString, MsSqlIntegratedAdapter } from "../src/db/mssqlIntegrated";
import type { DbConnectionConfig } from "../src/config/schema";

const base: DbConnectionConfig = {
  id: "1", name: "yerel", type: "mssql", authType: "integrated",
  host: process.env.WPO_TEST_MSSQL_HOST ?? "(localdb)\\MSSQLLocalDB", database: "master",
  permissions: { read: true, insert: true, update: true, delete: false },
  allowedTables: [], hiddenColumns: [], maxRows: 50, timeoutSec: 10,
};

describe("bağlantı cümlesi", () => {
  test("port ve örnek adı", () => {
    expect(buildConnectionString({ ...base, host: "192.168.1.10", port: 1433 })).toContain("Server=192.168.1.10,1433;");
    expect(buildConnectionString({ ...base, host: "PC\\SQLEXPRESS", port: 1433 })).toContain("Server=PC\\SQLEXPRESS;");
    expect(buildConnectionString(base)).toContain("Integrated Security=SSPI");
  });
});

// Gerçek SQL Server gerektirir; CI'da LocalDB ile çalışır.
const live = process.env.WPO_TEST_MSSQL_INTEGRATED === "1";

describe.skipIf(!live)("parolasız Windows girişi (gerçek sunucu)", () => {
  test("bağlan, oku, yaz, hata, şema", async () => {
    const a = new MsSqlIntegratedAdapter(base);
    await a.connect();
    try {
      await a.ping();

      const who = await a.query("SELECT SYSTEM_USER AS kullanici", { maxRows: 5, timeoutMs: 10_000 });
      expect(String(who.rows[0]!.kullanici).length).toBeGreaterThan(0);

      await a.query(
        "CREATE TABLE #urun (id INT IDENTITY PRIMARY KEY, ad NVARCHAR(50), fiyat DECIMAL(10,2), eklendi DATETIME, notu NVARCHAR(20) NULL)",
        { maxRows: 1, timeoutMs: 10_000 },
      );
      const ins = await a.query(
        "INSERT INTO #urun (ad, fiyat, eklendi) VALUES (N'Çay ğüşıöç', 12.50, '2026-12-09 10:00:00'), (N'Kahve', 30, GETDATE()), (N'Su', 5, GETDATE())",
        { maxRows: 1, timeoutMs: 10_000 },
      );
      expect(ins.affectedRows).toBe(3);

      const sel = await a.query("SELECT id, ad, fiyat, eklendi, notu FROM #urun ORDER BY id", { maxRows: 2, timeoutMs: 10_000 });
      expect(sel.rows.length).toBe(2);
      expect(sel.truncated).toBe(true);
      expect(sel.rows[0]).toEqual({ id: 1, ad: "Çay ğüşıöç", fiyat: "12.50", eklendi: "2026-12-09 10:00:00.000", notu: null });

      const one = await a.query("SELECT ad FROM #urun WHERE id = 3", { maxRows: 10, timeoutMs: 10_000 });
      expect(one.rows).toEqual([{ ad: "Su" }]);

      const empty = await a.query("SELECT ad FROM #urun WHERE id = 99", { maxRows: 10, timeoutMs: 10_000 });
      expect(empty.rows).toEqual([]);

      await expect(a.query("SELECT * FROM olmayan_tablo", { maxRows: 1, timeoutMs: 10_000 })).rejects.toThrow();
      // Hatadan sonra bağlantı hâlâ çalışıyor
      await a.ping();

      const schema = await a.getSchema();
      expect(schema.length).toBeGreaterThan(0);
    } finally {
      await a.close();
    }
  }, 120_000);
});
