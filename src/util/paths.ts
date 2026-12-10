import { basename, dirname, join } from "node:path";

/**
 * Exe'nin açılıştaki yolu. Güncelleme sırasında çalışan exe yeniden adlandırıldığında
 * process.execPath bazı sistemlerde yeni adı (.old) gösterebilir; bu yüzden baştan saklanır.
 */
export const EXE_PATH: string = process.execPath;

/**
 * Ayar, oturum ve log dosyalarının duracağı klasör.
 * - Derlenmiş exe: exe'nin bulunduğu klasör.
 * - Geliştirme (bun run): çalışma klasörü.
 * - WPO_HOME ortam değişkeni ikisini de ezer (test için).
 */
export function appDir(): string {
  if (process.env.WPO_HOME) return process.env.WPO_HOME;
  const exe = basename(EXE_PATH).toLowerCase();
  const isDevRuntime = exe === "bun" || exe === "bun.exe" || exe === "node" || exe === "node.exe";
  return isDevRuntime ? process.cwd() : dirname(EXE_PATH);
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
  get cacheDir() {
    return join(appDir(), "onbellek");
  },
};
