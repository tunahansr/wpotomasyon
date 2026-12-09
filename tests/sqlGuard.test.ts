import { describe, expect, test } from "bun:test";
import { checkSql, stripHiddenColumns } from "../src/db/sqlGuard";
import type { DbType } from "../src/config/schema";

const cfg = (type: DbType, over: Partial<Parameters<typeof checkSql>[1]> = {}) => ({
  type,
  permissions: { read: true, insert: false, update: false, delete: false },
  allowedTables: [] as string[],
  hiddenColumns: [] as string[],
  ...over,
});

describe("sqlGuard", () => {
  test("okuma yetkisiyle SELECT geçer", () => {
    const r = checkSql("SELECT id, ad FROM CARI WHERE id = 1", cfg("mssql"));
    expect(r.ok).toBe(true);
  });

  test("yetki kapalıyken UPDATE reddedilir", () => {
    const r = checkSql("UPDATE stok SET adet = 1 WHERE id = 2", cfg("mysql"));
    expect(r.ok).toBe(false);
  });

  test("yetki açıkken UPDATE geçer ve yazma olarak işaretlenir", () => {
    const r = checkSql("UPDATE stok SET adet = 1 WHERE id = 2", cfg("mysql", { permissions: { read: true, insert: false, update: true, delete: false } }));
    expect(r.ok && r.isWrite).toBe(true);
  });

  test("WHERE olmayan UPDATE / DELETE reddedilir", () => {
    const all = { read: true, insert: true, update: true, delete: true };
    expect(checkSql("UPDATE stok SET adet = 1", cfg("mysql", { permissions: all })).ok).toBe(false);
    expect(checkSql("DELETE FROM stok", cfg("postgres", { permissions: all })).ok).toBe(false);
  });

  test("birden fazla komut reddedilir", () => {
    expect(checkSql("SELECT 1; DROP TABLE x", cfg("mysql")).ok).toBe(false);
  });

  test("DROP / ALTER / TRUNCATE her zaman yasak", () => {
    const all = { read: true, insert: true, update: true, delete: true };
    for (const s of ["DROP TABLE stok", "ALTER TABLE stok ADD x INT", "TRUNCATE TABLE stok", "CREATE TABLE a (id int)"]) {
      expect(checkSql(s, cfg("mysql", { permissions: all })).ok).toBe(false);
    }
  });

  test("izinli tablo dışı reddedilir", () => {
    const c = cfg("mysql", { allowedTables: ["orders"] });
    expect(checkSql("SELECT id FROM orders", c).ok).toBe(true);
    expect(checkSql("SELECT id FROM customers", c).ok).toBe(false);
    expect(checkSql("SELECT o.id FROM orders o JOIN customers c ON c.id = o.cid", c).ok).toBe(false);
  });

  test("şemalı tablo adı izin listesinde eşleşir", () => {
    expect(checkSql("SELECT id FROM dbo.CARI", cfg("mssql", { allowedTables: ["dbo.CARI"] })).ok).toBe(true);
  });

  test("CTE adı tablo sayılmaz", () => {
    const r = checkSql("WITH a AS (SELECT id FROM orders) SELECT id FROM a", cfg("postgres", { allowedTables: ["orders"] }));
    expect(r.ok).toBe(true);
  });

  test("gizli kolon seçilemez, SELECT * engellenir", () => {
    const c = cfg("mssql", { hiddenColumns: ["CARI.TCKN"] });
    expect(checkSql("SELECT ad, TCKN FROM CARI", c).ok).toBe(false);
    expect(checkSql("SELECT * FROM CARI", c).ok).toBe(false);
    expect(checkSql("SELECT ad FROM CARI", c).ok).toBe(true);
    expect(checkSql("SELECT * FROM STOK", c).ok).toBe(true);
  });

  test("ayrıştırılamayan SQL reddedilir", () => {
    expect(checkSql("BU BIR SQL DEGIL", cfg("mysql")).ok).toBe(false);
  });

  test("sonuçtan gizli kolonlar silinir", () => {
    const rows = stripHiddenColumns([{ ad: "a", TCKN: "1" }], ["cari.tckn"]);
    expect(rows).toEqual([{ ad: "a" }]);
  });
});
