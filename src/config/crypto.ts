import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** AES-256-GCM. Çıktı: "v1:" + base64(iv | tag | şifreli veri) */
export function encrypt(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return "v1:" + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}

export function decrypt(key: Buffer, enc: string): string {
  if (!enc.startsWith("v1:")) throw new Error("Tanınmayan şifreli veri biçimi.");
  const buf = Buffer.from(enc.slice(3), "base64");
  const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}

export function newKey(): Buffer {
  return randomBytes(32);
}
