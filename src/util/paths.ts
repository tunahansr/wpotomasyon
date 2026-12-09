import { basename, dirname, join } from "node:path";

/**
 * Ayar, oturum ve log dosyalarının duracağı klasör.
 * - Derlenmiş exe: exe'nin bulunduğu klasör.
 * - Geliştirme (bun run): çalışma klasörü.
 * - WPO_HOME ortam değişkeni ikisini de ezer (test için).
 */
export function appDir(): string {
  if (process.env.WPO_HOME) return process.env.WPO_HOME;
  const exe = basename(process.execPath).toLowerCase();
  const isDevRuntime = exe === "bun" || exe === "bun.exe" || exe === "node" || exe === "node.exe";
  return isDevRuntime ? process.cwd() : dirname(process.execPath);
}

export const paths = {
  get config() {
    return join(appDir(), "wpotomasyon.config");
  },
  get masterKeyDev() {
    return join(appDir(), ".masterkey");
  },
  get sessionDir() {
    return join(appDir(), "oturum");
  },
  get logDir() {
    return join(appDir(), "log");
  },
};
