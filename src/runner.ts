import { ApiClient, ApiError } from "./api/client";
import { ConfigStore } from "./config/store";
import { DbManager } from "./db/manager";
import { log, pruneOldLogs } from "./util/logger";
import { APP_VERSION } from "./version";

const HEARTBEAT_MS = 5 * 60_000;

/** Hata ile çıkar. Çift tıklamayla açıldıysa pencere hemen kapanmasın diye Enter bekler. */
async function exitWithError(code: number): Promise<never> {
  if (process.stdin.isTTY) {
    process.stdout.write("\nKapatmak için Enter'a bas...");
    await new Promise((r) => process.stdin.once("data", r));
  }
  process.exit(code);
}

/** Botu çalıştırır. Şimdilik: ayarları yükle, veritabanlarına bağlan, lisansı doğrula, heartbeat gönder. */
export async function runBot() {
  pruneOldLogs();
  log.info(`WP Otomasyon ${APP_VERSION} başlıyor`);

  if (!ConfigStore.exists()) {
    log.error('Ayar dosyası yok. Önce "wpotomasyon.exe ayar" ile kurulum yap.');
    return exitWithError(2);
  }
  const store = ConfigStore.load();
  const licenseKey = store.licenseKey;
  if (!licenseKey) {
    log.error('Lisans anahtarı girilmemiş. "wpotomasyon.exe ayar" → Lisans anahtarı.');
    return exitWithError(2);
  }

  const api = new ApiClient(store.data.serverBaseUrl, licenseKey, store.data.channel);
  try {
    const lic = await api.activate();
    log.info(`Lisans geçerli: ${lic.customerName} (${lic.plan}), bitiş ${lic.expiresAt}`);
  } catch (e) {
    const msg = e instanceof ApiError ? `${e.code}: ${e.message}` : (e as Error).message;
    log.error(`Lisans doğrulanamadı: ${msg}`);
    return exitWithError(3);
  }

  const dbs = new DbManager(store);
  await dbs.connectAll();

  const started = Date.now();
  const beat = async () => {
    try {
      const r = await api.heartbeat({
        whatsapp: "not_configured",
        databases: dbs.status(),
        uptimeSec: Math.round((Date.now() - started) / 1000),
      });
      if (!r.active) {
        log.error(`Sunucu botu durdurdu: ${r.message ?? "lisans aktif değil"}`);
        await dbs.closeAll();
        process.exit(4);
      }
    } catch (e) {
      log.warn(`Heartbeat gönderilemedi: ${(e as Error).message}`);
    }
  };
  await beat();
  setInterval(beat, HEARTBEAT_MS);

  log.info("Hazır. WhatsApp bağlantısı bir sonraki aşamada eklenecek.");

  const shutdown = async () => {
    log.info("Kapanıyor...");
    await dbs.closeAll();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
