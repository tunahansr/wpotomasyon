import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { paths } from "../util/paths";
import { decrypt, encrypt, newKey } from "./crypto";
import { protectKey, unprotectKey } from "./dpapi";
import { APP_CHANNEL } from "../version";
import { emptyConfig, type AppConfig } from "./schema";

/** Ayar dosyasını yükler, kaydeder ve gizli alanları şifreler/çözer. */
export class ConfigStore {
  private masterKey: Buffer | null = null;
  /** Bu oturumda kaç kez kaydedildi (bot yeniden başlatma sorusu için). */
  saveCount = 0;

  constructor(public data: AppConfig) {}

  static exists(): boolean {
    return existsSync(paths.config);
  }

  static load(): ConfigStore {
    if (!ConfigStore.exists()) return new ConfigStore(emptyConfig());
    const raw = JSON.parse(readFileSync(paths.config, "utf8")) as AppConfig;
    if (raw.version !== 1) throw new Error(`Desteklenmeyen ayar sürümü: ${raw.version}`);
    return new ConfigStore({ ...emptyConfig(), ...raw });
  }

  /** Önce geçici dosyaya yazar, sonra yer değiştirir; yarım dosya kalmaz. */
  save() {
    const tmp = paths.config + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, paths.config);
    this.saveCount++;
  }

  private key(): Buffer {
    if (this.masterKey) return this.masterKey;
    if (!this.data.masterKeyProtected) {
      const k = newKey();
      this.data.masterKeyProtected = protectKey(k);
      this.masterKey = k;
    } else {
      this.masterKey = unprotectKey(this.data.masterKeyProtected);
    }
    return this.masterKey;
  }

  seal(plain: string): string {
    return encrypt(this.key(), plain);
  }

  open(enc: string | null | undefined): string | null {
    if (!enc) return null;
    return decrypt(this.key(), enc);
  }

  /** Geçerli güncelleme kanalı. */
  get channel(): "stable" | "test" {
    return this.data.channelSetByUser ? this.data.channel : APP_CHANNEL;
  }

  get autoUpdate(): boolean {
    return this.data.autoUpdate !== false;
  }

  get licenseKey(): string | null {
    return this.open(this.data.licenseKeyEnc);
  }

  set licenseKey(v: string | null) {
    this.data.licenseKeyEnc = v ? this.seal(v) : null;
  }
}
