import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore } from "../src/config/store";
import { emptyConfig } from "../src/config/schema";
import { DbManager } from "../src/db/manager";

let dir: string;
let dbFile: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wpo-m-"));
  process.env.WPO_HOME = dir;
  dbFile = join(dir, "shop.sqlite");
  const db = new Database(dbFile);
  db.exec("CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, password TEXT)");
  db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INT, total REAL)");
  for (let i = 1; i <= 30; i++) db.exec(`INSERT INTO orders (customer_id, total) VALUES (1, ${i * 10})`);
  db.exec("INSERT INTO customers (name, password) VALUES ('Ali', 'gizli')");
  db.close();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeStore(update: boolean) {
  const cfg = emptyConfig();
  cfg.databases.push({
    id: "x", name: "eticaret", type: "sqlite", filePath: dbFile,
    permissions: { read: true, insert: false, update, delete: false },
    allowedTables: [], hiddenColumns: ["customers.password"], maxRows: 10, timeoutSec: 5,
  });
  return new ConfigStore(cfg);
}

describe("DbManager (SQLite)", () => {
  test("şemada gizli kolon görünmez", async () => {
    const m = new DbManager(makeStore(false));
    await m.connectAll();
    const s = await m.schema("eticaret");
    const customers = s.find((t) => t.name === "customers")!;
    expect(customers.columns.map((c) => c.name)).toEqual(["id", "name"]);
    await m.closeAll();
  });

  test("satır limiti uygulanır", async () => {
    const m = new DbManager(makeStore(false));
    await m.connectAll();
    const r = await m.execute("eticaret", "SELECT id, total FROM orders", { by: "test" });
    expect(r.ok && r.result.rows.length).toBe(10);
    expect(r.ok && r.result.truncated).toBe(true);
    await m.closeAll();
  });

  test("yazma işlemi onaysız çalışmaz, onayla çalışır", async () => {
    const m = new DbManager(makeStore(true));
    await m.connectAll();
    const sql = "UPDATE orders SET total = 0 WHERE id = 1";
    const r1 = await m.execute("eticaret", sql, { by: "test" });
    expect(r1.ok).toBe(false);
    const r2 = await m.execute("eticaret", sql, { by: "test", confirmed: true });
    expect(r2.ok && r2.result.affectedRows).toBe(1);
    await m.closeAll();
  });

  test("bilinmeyen bağlantı adı", async () => {
    const m = new DbManager(makeStore(false));
    await m.connectAll();
    const r = await m.execute("yok", "SELECT 1", { by: "test" });
    expect(r.ok).toBe(false);
    await m.closeAll();
  });
});
