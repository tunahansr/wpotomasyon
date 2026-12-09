import { ApiClient, ApiError } from "./api/client";
import { ConfigStore } from "./config/store";
import { DbManager } from "./db/manager";
import { acquireLock, detachConsole, releaseLock, runningPid, writeStatus } from "./service/control";
import { log, pruneOldLogs, setConsoleLogging } from "./util/logger";
import { APP_VERSION } from "./version";

const HEARTBEAT_MS = 5 * 60_000;
const STATUS_MS = 30_000;

let background = false;

/** Hata ile çıkar. Ön planda çift tıklamayla açıldıysa pencere hemen kapanmasın diye Enter bekler. */
async function exitWithError(code: number): Promise<never> {
  releaseLock();
  if (!background && process.stdin.isTTY) {
    process.stdout.write("\nKapatmak için Enter'a bas...");
    await new Promise((r) => process.stdin.once("data", r));
  }
  process.exit(code);
}

/**
 * Botu çalıştırır: ayarları yükle, lisansı doğrula, veritabanlarına bağlan, heartbeat gönder.
 * `--background` ile açıldıysa konsol penceresi bırakılır, loglar sadece dosyaya yazılır.
 */
export async function runBot(opts: { background?: boolean } = {}) {
  background = !!opts.background;
  if (background) {
    setConsoleLogging(false);
    detachConsole();
  }

  if (!acquireLock()) {
    log.warn(`Bot zaten çalışıyor (PID ${runningPid()}). İkinci kopya açılmadı.`);
    if (!background) console.log('Ayarlar için "wpotomasyon.exe ayar", durdurmak için "wpotomasyon.exe durdur".');
    process.exit(0);
  }

  pruneOldLogs();
  log.info(`WP Otomasyon ${APP_VERSION} başlıyor${background ? " (arka plan)" : ""}`);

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

  const startedAt = new Date().toISOString();
  let licenseState = "doğrulanıyor";
  const dbs = new DbManager(store);

  const status = () =>
    writeStatus({
      pid: process.pid,
      version: APP_VERSION,
      startedAt,
      updatedAt: new Date().toISOString(),
      license: licenseState,
      whatsapp: "henüz yok",
      databases: dbs.status(),
    });
  status();

  const api = new ApiClient(store.data.serverBaseUrl, licenseKey, store.data.channel);
  try {
    const lic = await api.activate();
    licenseState = `geçerli (${lic.customerName}, bitiş ${lic.expiresAt.slice(0, 10)})`;
    log.info(`Lisans geçerli: ${lic.customerName} (${lic.plan}), bitiş ${lic.expiresAt}`);
  } catch (e) {
    const msg = e instanceof ApiError ? `${e.code}: ${e.message}` : (e as Error).message;
    log.error(`Lisans doğrulanamadı: ${msg}`);
    return exitWithError(3);
  }

  await dbs.connectAll();
  status();

  const beat = async () => {
    try {
      const r = await api.heartbeat({
        whatsapp: "not_configured",
        databases: dbs.status(),
        uptimeSec: Math.round((Date.now() - Date.parse(startedAt)) / 1000),
      });
      if (!r.active) {
        log.error(`Sunucu botu durdurdu: ${r.message ?? "lisans aktif değil"}`);
        await dbs.closeAll();
        releaseLock();
        process.exit(4);
      }
    } catch (e) {
      log.warn(`Heartbeat gönderilemedi: ${(e as Error).message}`);
    }
  };
  await beat();
  setInterval(beat, HEARTBEAT_MS);
  setInterval(status, STATUS_MS);

  log.info("Hazır. WhatsApp bağlantısı bir sonraki aşamada eklenecek.");

  const shutdown = async () => {
    log.info("Kapanıyor...");
    await dbs.closeAll();
    releaseLock();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("exit", releaseLock);
}
