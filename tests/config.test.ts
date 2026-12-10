import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decrypt, encrypt, newKey } from "../src/config/crypto";
import { attemptLogin, hashSecret, MAX_ATTEMPTS, newRecoveryCode, normalizeRecoveryCode, verifySecret } from "../src/config/password";
import { ConfigStore } from "../src/config/store";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wpo-"));
  process.env.WPO_HOME = dir;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("şifreleme", () => {
  test("AES-GCM gidiş dönüş", () => {
    const k = newKey();
    expect(decrypt(k, encrypt(k, "gizli parola ğüşıöç"))).toBe("gizli parola ğüşıöç");
  });

  test("yanlış anahtarla çözülemez", () => {
    expect(() => decrypt(newKey(), encrypt(newKey(), "x"))).toThrow();
  });
});

describe("yönetici şifresi", () => {
  test("hash doğrulama", () => {
    const h = hashSecret("çok-gizli-1");
    expect(verifySecret("çok-gizli-1", h)).toBe(true);
    expect(verifySecret("yanlis", h)).toBe(false);
  });

  test("5 yanlış denemede kilitlenir", () => {
    const auth = { passwordHash: hashSecret("dogru-sifre"), recoveryHash: "", failedAttempts: 0, lockedUntil: null };
    for (let i = 1; i < MAX_ATTEMPTS; i++) expect(attemptLogin(auth, "x")).toBe("wrong");
    expect(attemptLogin(auth, "x")).toBe("locked");
    expect(attemptLogin(auth, "dogru-sifre")).toBe("locked");
    expect(attemptLogin(auth, "dogru-sifre", Date.now() + 16 * 60_000)).toBe("ok");
  });

  test("kurtarma kodu biçimi", () => {
    const c = newRecoveryCode();
    expect(c).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
    expect(normalizeRecoveryCode(c.toLowerCase().replace(/-/g, " "))).toBe(c);
  });
});

describe("ayar dosyası", () => {
  test("gizli alanlar dosyada düz yazı olarak durmaz", () => {
    const s = ConfigStore.load();
    s.licenseKey = "WPO-AAAA-BBBB-CCCC-DDDD";
    s.data.databases.push({
      id: "1", name: "muhasebe", type: "mssql", host: "h", port: 1433, database: "d", user: "u",
      passwordEnc: s.seal("db-parolasi"),
      permissions: { read: true, insert: false, update: false, delete: false },
      allowedTables: [], hiddenColumns: [], maxRows: 200, timeoutSec: 15,
    });
    s.save();
    const raw = readFileSync(join(dir, "wpotomasyon.config"), "utf8");
    expect(raw).not.toContain("db-parolasi");
    expect(raw).not.toContain("WPO-AAAA");

    const again = ConfigStore.load();
    expect(again.licenseKey).toBe("WPO-AAAA-BBBB-CCCC-DDDD");
    expect(again.open(again.data.databases[0]!.passwordEnc)).toBe("db-parolasi");
    // Windows'ta DPAPI için PowerShell açılıyor; soğuk başlangıçta 5 sn'yi aşabiliyor.
  }, 60_000);
});
