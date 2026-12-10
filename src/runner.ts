import { Agent } from "./ai/agent";
import { SchemaCache } from "./ai/schemaCache";
import { ProxyLlm, type LlmClient } from "./ai/llm";
import { ApiClient, ApiError } from "./api/client";
import { ConfigStore } from "./config/store";
import { DbManager } from "./db/manager";
import { acquireLock, detachConsole, releaseLock, runningPid, startBackground, writeStatus } from "./service/control";
import { checkForUpdate, cleanupOldExe, installUpdate, isCompiledExe } from "./update/updater";
import { log, pruneOldLogs, setConsoleLogging } from "./util/logger";
import { handleMessage, type BotContext } from "./bot/handler";
import { APP_CHANNEL, APP_VERSION } from "./version";
import { BaileysProvider } from "./whatsapp/baileys";
import { CloudProvider } from "./whatsapp/cloud";
import type { WhatsAppProvider } from "./whatsapp/types";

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
  cleanupOldExe();
  log.info(`WP Otomasyon ${APP_VERSION} başlıyor${background ? " (arka plan)" : ""}`);

  if (!ConfigStore.exists()) {
    log.error('Ayar dosyası yok. Önce "wpotomasyon.exe ayar" ile kurulum yap.');
    return exitWithError(2);
  }
  const store = ConfigStore.load();
  const licenseKey = store.licenseKey;
  // Test kanalında, sunucu hazır olana kadar lisanssız çalışmaya izin verilir (Claude ve Business API kapalı).
  const allowUnlicensed = APP_CHANNEL === "test";
  if (!licenseKey && !allowUnlicensed) {
    log.error('Lisans anahtarı girilmemiş. "wpotomasyon.exe ayar" → Lisans anahtarı.');
    return exitWithError(2);
  }

  const startedAt = new Date().toISOString();
  let licenseState = "doğrulanıyor";
  let licensed = false;
  const dbs = new DbManager(store);
  let wa: WhatsAppProvider | null = null;

  const status = () =>
    writeStatus({
      pid: process.pid,
      version: APP_VERSION,
      startedAt,
      updatedAt: new Date().toISOString(),
      license: licenseState,
      whatsapp: wa ? wa.status() : "başlatılmadı",
      databases: dbs.status(),
    });
  status();

  const api = licenseKey ? new ApiClient(store.data.serverBaseUrl, licenseKey, store.channel) : null;
  if (api) {
    try {
      const lic = await api.activate();
      licensed = true;
      licenseState = `geçerli (${lic.customerName}, bitiş ${lic.expiresAt.slice(0, 10)})`;
      log.info(`Lisans geçerli: ${lic.customerName} (${lic.plan}), bitiş ${lic.expiresAt}`);
    } catch (e) {
      const msg = e instanceof ApiError ? `${e.code}: ${e.message}` : (e as Error).message;
      if (!allowUnlicensed) {
        log.error(`Lisans doğrulanamadı: ${msg}`);
        return exitWithError(3);
      }
      licenseState = `doğrulanamadı (${msg}), test modunda devam`;
      log.warn(`Lisans doğrulanamadı: ${msg}. Test sürümü olduğu için lisanssız devam ediliyor.`);
    }
  } else {
    licenseState = "girilmedi (test modu)";
    log.warn("Lisans anahtarı yok. Test sürümü olduğu için lisanssız devam ediliyor.");
  }

  await dbs.connectAll();
  status();

  // WhatsApp
  if (store.data.whatsapp.provider === "cloud") {
    if (api && licensed) wa = new CloudProvider(api);
    else log.error("Business API için geçerli lisans ve sunucu bağlantısı gerekiyor.");
  } else {
    wa = new BaileysProvider();
  }
  if (wa) {
    const llm: LlmClient | null = api && licensed ? new ProxyLlm(api) : null;
    if (llm) log.info(`Claude bağlantısı: ${llm.label}`);
    else log.warn("Claude bağlantısı yok (geçerli lisans ve sunucu gerekli).");
    const schemas = new SchemaCache(dbs);
    await schemas.load();
    setInterval(() => void schemas.load(true), 24 * 60 * 60_000);
    const ctx: BotContext = { store, dbs, wa, agent: llm ? new Agent(llm, dbs, schemas) : null, schemas };
    try {
      await wa.start((m) => handleMessage(ctx, m));
    } catch (e) {
      log.error(`WhatsApp başlatılamadı: ${(e as Error).message}`);
    }
  }
  status();

  const beat = async () => {
    if (!api || !licensed) return;
    try {
      const r = await api.heartbeat({
        whatsapp: wa?.status() ?? "yok",
        databases: dbs.status(),
        uptimeSec: Math.round((Date.now() - Date.parse(startedAt)) / 1000),
      });
      if (!r.active) {
        log.error(`Sunucu botu durdurdu: ${r.message ?? "lisans aktif değil"}`);
        await wa?.stop();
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

  // Otomatik güncelleme: ilk kontrol 1 dk sonra, sonra 6 saatte bir.
  let updating = false;
  const autoUpdate = async () => {
    if (updating || !store.autoUpdate || !isCompiledExe()) return;
    updating = true;
    try {
      const u = await checkForUpdate(store.channel);
      if (!u) return;
      log.info(`Yeni sürüm bulundu: ${u.version}. Kuruluyor...`);
      await installUpdate(u);
      // Yeni exe'yi başlatmadan önce WhatsApp ve veritabanı bağlantılarını bırak.
      await wa?.stop();
      await dbs.closeAll();
      releaseLock();
      const r = await startBackground();
      if (r.ok) log.info(`Yeni sürüm başlatıldı (PID ${r.pid}). Eski süreç kapanıyor.`);
      else log.error(`Yeni sürüm başlatılamadı: ${r.error}`);
      process.exit(0);
    } catch (e) {
      log.warn(`Güncelleme yapılamadı: ${(e as Error).message}`);
    } finally {
      updating = false;
    }
  };
  setTimeout(() => void autoUpdate(), Number(process.env.WPO_UPDATE_FIRST_DELAY_MS ?? 60_000));
  setInterval(() => void autoUpdate(), 6 * 60 * 60_000);

  log.info("Hazır.");

  const shutdown = async () => {
    log.info("Kapanıyor...");
    await wa?.stop();
    await dbs.closeAll();
    releaseLock();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("exit", releaseLock);
}
