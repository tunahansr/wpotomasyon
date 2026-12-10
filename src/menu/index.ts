import { checkbox, confirm, input, number, password, select } from "@inquirer/prompts";
import { randomUUID } from "node:crypto";
import {
  DB_TYPE_LABELS,
  DEFAULT_PERMISSIONS,
  DEFAULT_PORTS,
  type AppConfig,
  type DbConnectionConfig,
  type DbType,
  type Role,
} from "../config/schema";
import {
  attemptLogin,
  hashSecret,
  isLocked,
  MIN_PASSWORD_LENGTH,
  newRecoveryCode,
  normalizeRecoveryCode,
  verifySecret,
} from "../config/password";
import { ConfigStore } from "../config/store";
import { testConnection } from "../db/manager";
import {
  autostartEnabled,
  disableAutostart,
  enableAutostart,
  readStatus,
  runningPid,
  startBackground,
  stopBackground,
  openMenuWindow,
} from "../service/control";
import { paths } from "../util/paths";
import { APP_CHANNEL } from "../version";
import { clearSession, pairDevice, sessionInfo } from "../whatsapp/baileys";
import { ApiClient } from "../api/client";
import QRCode from "qrcode";
import { checkForUpdate, cleanupOldExe, installUpdate, isCompiledExe } from "../update/updater";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "../util/logger";
import { APP_VERSION } from "../version";
import { banner, color, fail, info, ok, pause } from "./ui";

let availableUpdate: string | null = null;

export async function runSettings() {
  cleanupOldExe();
  const store = ConfigStore.load();
  banner(APP_VERSION, store.channel);

  if (!store.data.admin) {
    await firstSetup(store);
  } else if (!(await login(store))) {
    return;
  }

  if (isCompiledExe()) {
    // Arka planda sessizce kontrol et; ana menüde gösterilir.
    void checkForUpdate(store.channel)
      .then((u) => (availableUpdate = u?.version ?? null))
      .catch(() => {});
  }
  await ensureBotVersion();
  const savesBefore = store.saveCount;
  await mainMenu(store);
  await onExit(store, store.saveCount !== savesBefore);
}

async function onExit(store: ConfigStore, changed: boolean) {
  const pid = runningPid();
  if (pid && changed) {
    if (await confirm({ message: "Ayarlar değişti. Bot yeniden başlatılsın mı?", default: true })) {
      await restartBot();
    }
  } else if (!pid && (store.licenseKey || APP_CHANNEL === "test")) {
    if (await confirm({ message: "Bot şu an çalışmıyor. Arka planda başlatılsın mı?", default: true })) {
      await startBot();
    }
  }
  console.log(color.gray("Çıkıldı. Bot arka planda çalışmaya devam eder; bu pencereyi kapatabilirsin."));
}

/** Arka plandaki bot bu exe'den farklı bir sürümse durdurup bu sürümle yeniden başlatır. */
async function ensureBotVersion() {
  const pid = runningPid();
  if (!pid) return;
  const st = readStatus();
  if (st && st.version !== APP_VERSION) {
    info(`Arka planda eski sürüm (${st.version}) çalışıyor. Bot ${APP_VERSION} ile yeniden başlatılıyor...`);
    log.info(`Menü, botu ${st.version} → ${APP_VERSION} sürümüne geçirmek için yeniden başlatıyor.`);
    await restartBot();
    await pause();
  }
}

async function startBot() {
  info("Bot başlatılıyor...");
  const r = await startBackground();
  if (r.ok) ok(`Bot arka planda çalışıyor (PID ${r.pid}).`);
  else {
    fail(`Bot başlatılamadı: ${r.error}`);
    log.error(`Bot menüden başlatılamadı: ${r.error}`);
  }
}

async function restartBot() {
  info("Bot durduruluyor...");
  if (!(await stopBackground())) {
    fail("Bot durdurulamadı.");
    return;
  }
  await startBot();
}

// ───────────────────────── Şifre ─────────────────────────

async function askNewPassword(): Promise<string> {
  for (;;) {
    const p1 = await password({
      message: "Yeni yönetici şifresi:",
      mask: "*",
      validate: (v) => v.length >= MIN_PASSWORD_LENGTH || `En az ${MIN_PASSWORD_LENGTH} karakter olmalı.`,
    });
    const p2 = await password({ message: "Şifreyi tekrar gir:", mask: "*" });
    if (p1 === p2) return p1;
    fail("Şifreler aynı değil. Tekrar dene.");
  }
}

function showRecoveryCode(code: string) {
  console.log();
  console.log(color.yellow("  KURTARMA KODU (bir yere not et, bir daha gösterilmeyecek):"));
  console.log(color.bold("  " + code));
  console.log(color.gray("  Şifreni unutursan bu kodla yeni şifre belirleyebilirsin.\n"));
}

async function firstSetup(store: ConfigStore) {
  console.log(color.bold("İlk kurulum. Önce bu menü için bir yönetici şifresi belirle.\n"));
  const pw = await askNewPassword();
  const code = newRecoveryCode();
  store.data.admin = {
    passwordHash: hashSecret(pw),
    recoveryHash: hashSecret(code.replace(/-/g, "")),
    failedAttempts: 0,
    lockedUntil: null,
  };
  store.save();
  ok("Şifre kaydedildi.");
  showRecoveryCode(code);
  log.audit("Yönetici şifresi oluşturuldu");
  await pause();
}

async function login(store: ConfigStore): Promise<boolean> {
  const admin = store.data.admin!;
  for (;;) {
    if (isLocked(admin)) {
      const mins = Math.ceil((Date.parse(admin.lockedUntil!) - Date.now()) / 60_000);
      fail(`Çok fazla hatalı deneme. Menü ${mins} dakika kilitli.`);
      const useCode = await confirm({ message: "Kurtarma koduyla şifre sıfırlamak ister misin?", default: false });
      if (useCode) return recover(store);
      return false;
    }
    const pw = await password({ message: "Yönetici şifresi (unuttuysan boş bırak):", mask: "*" });
    if (pw === "") {
      const useCode = await confirm({ message: "Kurtarma koduyla şifre sıfırlamak ister misin?", default: true });
      if (useCode) return recover(store);
      continue;
    }
    const r = attemptLogin(admin, pw);
    store.save();
    if (r === "ok") {
      log.audit("Ayar menüsüne giriş yapıldı");
      return true;
    }
    log.audit("Hatalı ayar menüsü şifresi");
    if (r === "wrong") fail("Şifre yanlış.");
  }
}

async function recover(store: ConfigStore): Promise<boolean> {
  const admin = store.data.admin!;
  const code = await input({ message: "Kurtarma kodu:" });
  const normalized = normalizeRecoveryCode(code).replace(/-/g, "");
  if (!verifySecret(normalized, admin.recoveryHash)) {
    fail("Kurtarma kodu yanlış.");
    log.audit("Hatalı kurtarma kodu");
    return false;
  }
  const pw = await askNewPassword();
  const newCode = newRecoveryCode();
  admin.passwordHash = hashSecret(pw);
  admin.recoveryHash = hashSecret(newCode.replace(/-/g, ""));
  admin.failedAttempts = 0;
  admin.lockedUntil = null;
  store.save();
  ok("Yeni şifre kaydedildi. Eski kurtarma kodu artık geçersiz.");
  showRecoveryCode(newCode);
  log.audit("Şifre kurtarma koduyla sıfırlandı");
  await pause();
  return true;
}

async function changePassword(store: ConfigStore) {
  const current = await password({ message: "Mevcut şifre:", mask: "*" });
  if (!verifySecret(current, store.data.admin!.passwordHash)) {
    fail("Mevcut şifre yanlış.");
    return;
  }
  const pw = await askNewPassword();
  store.data.admin!.passwordHash = hashSecret(pw);
  store.save();
  ok("Şifre değiştirildi.");
  log.audit("Yönetici şifresi değiştirildi");
}

// ───────────────────────── Ana menü ─────────────────────────

async function mainMenu(store: ConfigStore) {
  for (;;) {
    banner(APP_VERSION, store.channel);
    printStatus(store.data, store);
    const choice = await select({
      message: "Ne yapmak istiyorsun?",
      pageSize: 12,
      choices: [
        { name: runningPid() ? "Bot: durdur / yeniden başlat" : "Bot: arka planda başlat", value: "bot" },
        { name: "Veritabanı bağlantıları ve yetkileri", value: "db" },
        { name: "Yetkili WhatsApp numaraları", value: "users" },
        { name: "WhatsApp bağlantısı", value: "wa" },
        { name: "Lisans anahtarı", value: "license" },
        { name: `Claude bağlantısı (${claudeModeLabel(store)})`, value: "claude" },
        { name: `Güncellemeler (${APP_VERSION}, kanal: ${store.channel})`, value: "updates" },
        { name: `Windows açılışında otomatik başlat (${autostartEnabled() ? "açık" : "kapalı"})`, value: "autostart" },
        { name: "Son logları göster", value: "logs" },
        { name: "Şifre değiştir", value: "password" },
        { name: "Gelişmiş: sunucu adresi", value: "server" },
        { name: "Çıkış", value: "exit" },
      ],
    });
    switch (choice) {
      case "bot":
        await botMenu();
        break;
      case "autostart":
        await autostartMenu();
        break;
      case "logs":
        showLogs();
        await pause();
        break;
      case "db":
        await dbMenu(store);
        break;
      case "users":
        await usersMenu(store);
        break;
      case "wa":
        await whatsappMenu(store);
        break;
      case "license":
        await licenseMenu(store);
        break;
      case "claude":
        await claudeMenu(store);
        break;
      case "updates":
        await updatesMenu(store);
        break;
      case "password":
        await changePassword(store);
        await pause();
        break;
      case "server":
        await serverMenu(store);
        break;
      case "exit":
        return;
    }
  }
}

function printStatus(cfg: AppConfig, store: ConfigStore) {
  const pid = runningPid();
  const st = pid ? readStatus() : null;
  console.log(`  Bot            ${pid ? color.green(`● çalışıyor (PID ${pid})`) : color.yellow("○ durdu")}`);
  if (st) {
    console.log(`  Lisans durumu  ${st.license}`);
    for (const d of st.databases) {
      console.log(`    ${d.name.padEnd(14)} ${d.connected ? color.green("bağlı") : color.red("bağlı değil")}${d.error ? color.gray(" " + d.error.slice(0, 60)) : ""}`);
    }
  }
  if (availableUpdate) console.log(color.cyan(`  Yeni sürüm var: ${availableUpdate} (Güncellemeler menüsünden kur)`));
  const lic = store.data.licenseKeyEnc ? color.green("girildi") : color.yellow("girilmedi");
  console.log(`  Lisans         ${lic}`);
  console.log(`  Veritabanları  ${cfg.databases.length} bağlantı`);
  console.log(`  Yetkililer     ${cfg.users.length} numara\n`);
}

// ───────────────────────── WhatsApp ─────────────────────────

async function whatsappMenu(store: ConfigStore) {
  for (;;) {
    banner(APP_VERSION, store.channel);
    console.log(color.bold("WhatsApp bağlantısı\n"));
    const provider = store.data.whatsapp.provider;
    if (provider === "baileys") {
      const s = sessionInfo();
      console.log(`  Tip      QR ile bağlı cihaz (telefondaki WhatsApp / WhatsApp Business uygulaması)`);
      console.log(`  Durum    ${s.paired ? color.green(`eşleşmiş (+${s.me ?? "?"})`) : color.yellow("eşleşmemiş")}\n`);
      info("Numara bir telefonda açık olmalı. Telefon: WhatsApp → Bağlı cihazlar → Cihaz bağla.\n");
    } else {
      console.log(`  Tip      Resmi WhatsApp Business Cloud API (Meta)`);
      info("\n  Numara telefonda açık olmak zorunda değil. Mesajlar Meta'dan sunucumuza gelir,");
      info("  exe onları sunucudan alır. Numara bilgileri (Phone Number ID, erişim anahtarı)");
      info("  lisansa yönetim panelinden tanımlanır; burada girilmez.\n");
    }

    const choices =
      provider === "baileys"
        ? [
            { name: "QR kod ile bağla", value: "qr" },
            { name: "Eşleştirme kodu ile bağla (QR okutamıyorsan)", value: "code" },
            ...(sessionInfo().paired ? [{ name: color.red("Oturumu sıfırla (bağlantıyı kaldır)"), value: "reset" }] : []),
            { name: "Bağlantı tipini değiştir → Business Cloud API", value: "switch" },
            { name: "‹ Geri", value: "back" },
          ]
        : [
            { name: "Sunucudan Business API durumunu kontrol et", value: "check" },
            { name: "Bağlantı tipini değiştir → QR ile bağlı cihaz", value: "switch" },
            { name: "‹ Geri", value: "back" },
          ];
    const choice = await select({ message: "İşlem:", choices });
    if (choice === "back") return;

    if (choice === "switch") {
      store.data.whatsapp.provider = provider === "baileys" ? "cloud" : "baileys";
      store.save();
      log.audit("WhatsApp bağlantı tipi değişti", { provider: store.data.whatsapp.provider });
      continue;
    }
    if (choice === "check") {
      await checkCloud(store);
      await pause();
      continue;
    }
    if (choice === "reset") {
      if (await confirm({ message: "WhatsApp oturumu silinsin mi? Yeniden QR okutman gerekir.", default: false })) {
        const wasRunning = !!runningPid();
        if (wasRunning) await stopBackground();
        clearSession();
        log.audit("WhatsApp oturumu sıfırlandı");
        ok("Oturum silindi. Telefondaki Bağlı cihazlar listesinden de kaldırabilirsin.");
        await pause();
      }
      continue;
    }
    await pair(choice as "qr" | "code");
    await pause();
  }
}

async function pair(method: "qr" | "code") {
  let phone: string | undefined;
  if (method === "code") {
    phone = (
      await input({
        message: "Bağlanacak WhatsApp numarası (ülke koduyla, örnek 905551112233):",
        validate: (v) => (v.replace(/\D/g, "").length >= 10 ? true : "Geçerli bir numara gir."),
      })
    ).replace(/\D/g, "");
  }

  const wasRunning = !!runningPid();
  if (wasRunning) {
    info("Eşleştirme için bot geçici olarak durduruluyor...");
    await stopBackground();
  }
  if (sessionInfo().paired) clearSession();

  info("WhatsApp'a bağlanılıyor...");
  const r = await pairDevice({
    method,
    phone,
    onQr: async (qr) => {
      const art = await QRCode.toString(qr, { type: "terminal", small: true });
      console.clear();
      console.log(color.bold("Telefonda: WhatsApp → Ayarlar → Bağlı cihazlar → Cihaz bağla\n"));
      console.log(art);
      info("QR kod yaklaşık 20 saniyede bir yenilenir. İptal için Ctrl+C.");
    },
    onCode: (code) => {
      console.log();
      console.log(color.bold("Telefonda: WhatsApp → Bağlı cihazlar → Cihaz bağla → Bunun yerine telefon numarasıyla bağlan"));
      console.log(`\n  Eşleştirme kodu:  ${color.cyan(color.bold(code.match(/.{1,4}/g)?.join("-") ?? code))}\n`);
    },
    onStatus: (m) => info(m),
  });

  if (r.ok) {
    ok(`WhatsApp bağlandı${r.me ? ` (+${r.me})` : ""}.`);
    log.audit("WhatsApp eşleştirildi", { me: r.me });
    if (runningPid()) await stopBackground();
    await startBot();
    info("Test için: yetkili bir numaradan veya telefondaki \"kendine mesaj\" sohbetinden /durum yaz.");
  } else {
    fail(r.error);
    log.warn(`WhatsApp eşleştirme başarısız: ${r.error}`);
    if (wasRunning) await startBot();
  }
}

async function checkCloud(store: ConfigStore) {
  const key = store.licenseKey;
  if (!key) {
    fail("Önce lisans anahtarını gir.");
    return;
  }
  try {
    const api = new ApiClient(store.data.serverBaseUrl, key, store.channel);
    await api.activate();
    const i = await api.whatsappInfo();
    if (i.configured) ok(`Business API tanımlı: ${i.displayPhoneNumber ?? "?"} ${i.verifiedName ?? ""} (kalite: ${i.qualityRating ?? "?"})`);
    else fail("Bu lisans için Business API henüz panelden tanımlanmamış.");
  } catch (e) {
    fail(`Sunucuya ulaşılamadı: ${(e as Error).message}`);
  }
}

// ───────────────────────── Bot ─────────────────────────

async function botMenu() {
  const pid = runningPid();
  if (!pid) {
    await startBot();
    await pause();
    return;
  }
  const action = await select({
    message: `Bot çalışıyor (PID ${pid}).`,
    choices: [
      { name: "Yeniden başlat (ayar değişikliklerini uygular)", value: "restart" },
      { name: "Durdur", value: "stop" },
      { name: "‹ Geri", value: "back" },
    ],
  });
  if (action === "restart") await restartBot();
  if (action === "stop") {
    if (await stopBackground()) ok("Bot durduruldu.");
    else fail("Bot durdurulamadı.");
  }
  if (action !== "back") await pause();
}

async function autostartMenu() {
  if (process.platform !== "win32") {
    info("Bu özellik sadece Windows'ta çalışır.");
    await pause();
    return;
  }
  if (autostartEnabled()) {
    if (await confirm({ message: "Otomatik başlatma kapatılsın mı?", default: false })) {
      if (disableAutostart()) ok("Otomatik başlatma kapatıldı.");
      else fail("Kapatılamadı.");
    }
  } else {
    const r = enableAutostart();
    if (r.ok && r.mode === "system") {
      ok("Bot, bilgisayar açıldıktan 1 dakika sonra kendiliğinden başlayacak (SYSTEM hesabıyla).");
      info("Not: MSSQL parolasız Windows girişi bu durumda SYSTEM hesabıyla yapılır.");
    } else if (r.ok) {
      ok("Bot, bu Windows kullanıcısı oturum açınca kendiliğinden başlayacak.");
      info("Bilgisayar açılışında (oturum açmadan) başlaması için exe'yi bir kez yönetici olarak açıp bu ayarı tekrar yap.");
    } else fail(`Ayarlanamadı: ${r.error}`);
  }
  await pause();
}

function showLogs() {
  const file = join(paths.logDir, `${new Date().toISOString().slice(0, 10)}.log`);
  if (!existsSync(file)) {
    info("Bugün için log yok.");
    return;
  }
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  console.log(color.gray(`${file} (son 30 satır)\n`));
  for (const l of lines.slice(-30)) {
    console.log(l.includes("[ERROR]") ? color.red(l) : l.includes("[WARN]") ? color.yellow(l) : l);
  }
}

// ───────────────────────── Veritabanları ─────────────────────────

function permSummary(d: DbConnectionConfig) {
  const p = d.permissions;
  const parts = [p.read && "okuma", p.insert && "ekleme", p.update && "güncelleme", p.delete && "silme"].filter(Boolean);
  return parts.length ? parts.join(", ") : "yetki yok";
}

async function dbMenu(store: ConfigStore) {
  for (;;) {
    banner(APP_VERSION, store.channel);
    console.log(color.bold("Veritabanı bağlantıları\n"));
    const dbs = store.data.databases;
    const choice = await select({
      message: dbs.length ? "Bir bağlantı seç:" : "Henüz bağlantı yok.",
      pageSize: 15,
      choices: [
        ...dbs.map((d) => ({
          name: `${d.name.padEnd(16)} ${DB_TYPE_LABELS[d.type].padEnd(16)} ${color.gray(permSummary(d))}`,
          value: d.id,
        })),
        { name: color.cyan("+ Yeni bağlantı ekle"), value: "__add" },
        { name: "‹ Geri", value: "__back" },
      ],
    });
    if (choice === "__back") return;
    if (choice === "__add") {
      const d = await dbForm(store);
      if (d) {
        store.data.databases.push(d);
        store.save();
        ok(`"${d.name}" eklendi.`);
        log.audit("Veritabanı bağlantısı eklendi", { name: d.name, type: d.type });
        if (await confirm({ message: "Bağlantıyı şimdi test edelim mi?", default: true })) await runTest(store, d);
        await pause();
      }
      continue;
    }
    const d = dbs.find((x) => x.id === choice);
    if (d) await dbDetail(store, d);
  }
}

async function dbForm(store: ConfigStore, existing?: DbConnectionConfig): Promise<DbConnectionConfig | null> {
  const type = (await select({
    message: "Veritabanı tipi:",
    default: existing?.type,
    choices: (Object.keys(DB_TYPE_LABELS) as DbType[]).map((t) => ({ name: DB_TYPE_LABELS[t], value: t })),
  })) as DbType;

  const name = await input({
    message: "Bağlantı adı (örnek: muhasebe):",
    default: existing?.name,
    validate: (v) => {
      if (!/^[a-z0-9_]{2,32}$/.test(v)) return "Sadece küçük harf, rakam ve _ (2-32 karakter).";
      const clash = store.data.databases.some((d) => d.name === v && d.id !== existing?.id);
      return clash ? "Bu adda bir bağlantı zaten var." : true;
    },
  });

  const base: DbConnectionConfig = existing
    ? { ...existing, type, name }
    : {
        id: randomUUID(),
        name,
        type,
        permissions: { ...DEFAULT_PERMISSIONS },
        allowedTables: [],
        hiddenColumns: [],
        maxRows: 200,
        timeoutSec: 15,
      };

  if (type === "sqlite") {
    base.filePath = await input({ message: "SQLite dosya yolu:", default: existing?.filePath });
    delete base.host;
    delete base.port;
    delete base.user;
    delete base.passwordEnc;
    return base;
  }

  base.host = await input({ message: "Sunucu (IP veya ad):", default: existing?.host ?? "localhost" });
  base.port =
    (await number({ message: "Port:", default: existing?.port ?? DEFAULT_PORTS[type], min: 1, max: 65535 })) ??
    DEFAULT_PORTS[type];
  base.database = await input({ message: "Veritabanı adı:", default: existing?.database });

  if (type === "mssql") {
    base.authType = (await select({
      message: "Kimlik doğrulama:",
      default: existing?.authType ?? "sql",
      choices: [
        { name: "SQL Server girişi (kullanıcı adı + parola)", value: "sql" },
        { name: "Windows girişi, parolasız (bu bilgisayardaki Windows oturumuyla)", value: "integrated" },
        { name: "Windows girişi, parolalı (alan adı\\kullanıcı + Windows parolası)", value: "windows" },
      ],
    })) as "sql" | "windows" | "integrated";
  } else {
    delete base.authType;
  }
  const windowsAuth = type === "mssql" && base.authType === "windows";

  if (type === "mssql" && base.authType === "integrated") {
    info("Giriş, exe'yi çalıştıran Windows hesabıyla yapılır. Servis olarak çalışırsa servisin hesabı kullanılır.");
    info("Adlandırılmış örnek için sunucuya PC\\SQLEXPRESS yazabilirsin.");
    delete base.domain;
    delete base.user;
    delete base.passwordEnc;
    base.encrypt = await confirm({ message: "TLS şifreleme kullanılsın mı?", default: existing?.encrypt ?? false });
    base.trustServerCertificate = await confirm({
      message: "Sunucu sertifikasına güvenilsin mi (kendinden imzalı)?",
      default: existing?.trustServerCertificate ?? true,
    });
    return base;
  }

  if (windowsAuth) {
    info("Windows girişi NTLM ile yapılır. Windows hesabının parolası gerekir.");
    base.domain = await input({
      message: "Alan adı (domain) veya bilgisayar adı:",
      default: existing?.domain ?? process.env.USERDOMAIN ?? "",
    });
    base.user = await input({
      message: "Windows kullanıcı adı:",
      default: existing?.user ?? process.env.USERNAME ?? "",
    });
  } else {
    delete base.domain;
    base.user = await input({ message: "Kullanıcı adı:", default: existing?.user });
  }
  const pw = await password({
    message:
      (windowsAuth ? "Windows parolası" : "Parola") + (existing ? " (değiştirmeyeceksen boş bırak):" : ":"),
    mask: "*",
  });
  if (pw) base.passwordEnc = store.seal(pw);

  if (type === "mssql") {
    base.encrypt = await confirm({ message: "TLS şifreleme kullanılsın mı?", default: existing?.encrypt ?? false });
    base.trustServerCertificate = await confirm({
      message: "Sunucu sertifikasına güvenilsin mi (kendinden imzalı)?",
      default: existing?.trustServerCertificate ?? true,
    });
  }
  return base;
}

async function runTest(store: ConfigStore, d: DbConnectionConfig) {
  info("Bağlanılıyor...");
  const r = await testConnection(d, store.open(d.passwordEnc));
  if (r.ok) ok(`Bağlantı başarılı (${r.ms} ms, ${r.tableCount} tablo).`);
  else fail(`Bağlantı başarısız: ${r.error}`);
}

async function dbDetail(store: ConfigStore, d: DbConnectionConfig) {
  for (;;) {
    banner(APP_VERSION, store.channel);
    console.log(color.bold(`${d.name}  ·  ${DB_TYPE_LABELS[d.type]}`));
    console.log(color.gray(d.type === "sqlite" ? d.filePath ?? "" : `${d.host}:${d.port} / ${d.database}`));
    if (d.type === "mssql") {
      console.log(
        color.gray(
          d.authType === "integrated"
            ? "Windows girişi: parolasız (oturum hesabı)"
            : d.authType === "windows"
              ? `Windows girişi: ${d.domain ? d.domain + "\\" : ""}${d.user}`
              : `SQL girişi: ${d.user}`,
        ),
      );
    }
    console.log();
    console.log(`  Yetkiler        ${permSummary(d)}`);
    console.log(`  Yapı değiştirme ${color.gray("her zaman yasak (CREATE, ALTER, DROP, TRUNCATE)")}`);
    console.log(`  İzinli tablolar ${d.allowedTables.length ? d.allowedTables.join(", ") : "tümü"}`);
    console.log(`  Gizli kolonlar  ${d.hiddenColumns.length ? d.hiddenColumns.join(", ") : "yok"}`);
    console.log(`  Limitler        en fazla ${d.maxRows} satır · ${d.timeoutSec} sn zaman aşımı\n`);

    const choice = await select({
      message: "İşlem:",
      pageSize: 10,
      choices: [
        { name: "Bağlantıyı test et", value: "test" },
        { name: "Yetkileri düzenle", value: "perm" },
        { name: "İzinli tablolar", value: "tables" },
        { name: "Gizli kolonlar", value: "hidden" },
        { name: "Limitler", value: "limits" },
        { name: "Bağlantı bilgilerini düzenle", value: "edit" },
        { name: color.red("Bağlantıyı sil"), value: "delete" },
        { name: "‹ Geri", value: "back" },
      ],
    });

    if (choice === "back") return;
    if (choice === "test") {
      await runTest(store, d);
      await pause();
      continue;
    }
    if (choice === "perm") {
      const sel = await checkbox({
        message: "Açık olacak yetkiler (boşluk ile seç, Enter ile kaydet):",
        choices: [
          { name: "Okuma (SELECT)", value: "read", checked: d.permissions.read },
          { name: "Ekleme (INSERT)", value: "insert", checked: d.permissions.insert },
          { name: "Güncelleme (UPDATE)", value: "update", checked: d.permissions.update },
          { name: "Silme (DELETE)", value: "delete", checked: d.permissions.delete },
        ],
      });
      d.permissions = {
        read: sel.includes("read"),
        insert: sel.includes("insert"),
        update: sel.includes("update"),
        delete: sel.includes("delete"),
      };
      info("Yazma işlemleri (ekleme, güncelleme, silme) WhatsApp'ta \"ONAY\" yazılınca çalışır.");
    }
    if (choice === "tables") {
      const v = await input({
        message: "İzinli tablolar (virgülle ayır, boş = tümü):",
        default: d.allowedTables.join(", "),
      });
      d.allowedTables = splitList(v);
    }
    if (choice === "hidden") {
      info("Örnek: CARI.TCKN, users.password veya sadece iban (tüm tablolarda).");
      const v = await input({ message: "Gizli kolonlar (virgülle ayır):", default: d.hiddenColumns.join(", ") });
      d.hiddenColumns = splitList(v);
    }
    if (choice === "limits") {
      d.maxRows = (await number({ message: "En fazla satır:", default: d.maxRows, min: 1, max: 5000 })) ?? d.maxRows;
      d.timeoutSec =
        (await number({ message: "Zaman aşımı (sn):", default: d.timeoutSec, min: 1, max: 300 })) ?? d.timeoutSec;
    }
    if (choice === "edit") {
      const updated = await dbForm(store, d);
      if (updated) Object.assign(d, updated);
    }
    if (choice === "delete") {
      const sure = await confirm({ message: `"${d.name}" bağlantısı silinsin mi?`, default: false });
      if (sure) {
        store.data.databases = store.data.databases.filter((x) => x.id !== d.id);
        store.save();
        log.audit("Veritabanı bağlantısı silindi", { name: d.name });
        ok("Silindi.");
        await pause();
        return;
      }
      continue;
    }
    store.save();
    log.audit("Veritabanı ayarı değişti", { name: d.name, change: choice });
    ok("Kaydedildi.");
  }
}

function splitList(v: string) {
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// ───────────────────────── Yetkili numaralar ─────────────────────────

const ROLE_LABELS: Record<Role, string> = {
  yonetici: "Yönetici (bağlantıda açık olan tüm yetkiler)",
  personel: "Personel (sadece okuma)",
};

async function usersMenu(store: ConfigStore) {
  for (;;) {
    banner(APP_VERSION, store.channel);
    console.log(color.bold("Yetkili WhatsApp numaraları\n"));
    info("Listede olmayan numaralardan gelen mesajlara cevap verilmez.\n");
    const users = store.data.users;
    const choice = await select({
      message: users.length ? "Bir numara seç:" : "Henüz yetkili numara yok.",
      pageSize: 15,
      choices: [
        ...users.map((u) => ({
          name: `+${u.phone.padEnd(14)} ${u.name.padEnd(18)} ${color.gray(u.role)}`,
          value: u.phone,
        })),
        { name: color.cyan("+ Numara ekle"), value: "__add" },
        { name: "‹ Geri", value: "__back" },
      ],
    });
    if (choice === "__back") return;
    if (choice === "__add") {
      const phone = (
        await input({
          message: "Numara (ülke koduyla, örnek 905551112233):",
          validate: (v) => {
            const d = v.replace(/\D/g, "");
            if (d.length < 10 || d.length > 15) return "Geçerli bir numara gir.";
            return users.some((u) => u.phone === d) ? "Bu numara zaten ekli." : true;
          },
        })
      ).replace(/\D/g, "");
      const name = await input({ message: "İsim:" });
      const role = (await select({
        message: "Rol:",
        choices: (Object.keys(ROLE_LABELS) as Role[]).map((r) => ({ name: ROLE_LABELS[r], value: r })),
      })) as Role;
      users.push({ phone, name, role });
      store.save();
      log.audit("Yetkili numara eklendi", { phone, role });
      ok("Eklendi.");
      continue;
    }
    const u = users.find((x) => x.phone === choice)!;
    const action = await select({
      message: `+${u.phone} (${u.name})`,
      choices: [
        { name: "Rolü değiştir", value: "role" },
        { name: color.red("Sil"), value: "delete" },
        { name: "‹ Geri", value: "back" },
      ],
    });
    if (action === "role") {
      u.role = (await select({
        message: "Rol:",
        default: u.role,
        choices: (Object.keys(ROLE_LABELS) as Role[]).map((r) => ({ name: ROLE_LABELS[r], value: r })),
      })) as Role;
      store.save();
      log.audit("Yetkili rolü değişti", { phone: u.phone, role: u.role });
    }
    if (action === "delete" && (await confirm({ message: "Silinsin mi?", default: false }))) {
      store.data.users = users.filter((x) => x.phone !== u.phone);
      store.save();
      log.audit("Yetkili numara silindi", { phone: u.phone });
    }
  }
}

// ───────────────────────── Diğer ─────────────────────────

function claudeModeLabel(store: ConfigStore) {
  return store.data.licenseKeyEnc ? "sunucu üzerinden" : "kapalı (lisans yok)";
}

async function claudeMenu(store: ConfigStore) {
  banner(APP_VERSION, store.channel);
  console.log(color.bold("Claude bağlantısı\n"));
  info("  Claude, lisansla sunucu üzerinden çalışır. Anthropic anahtarı ve model sunucu panelinden ayarlanır.\n");
  const key = store.licenseKey;
  if (!key) {
    fail("Önce lisans anahtarını gir.");
    await pause();
    return;
  }
  if (!(await confirm({ message: "Sunucu üzerinden Claude'a deneme isteği gönderilsin mi?", default: true }))) return;
  info("Deneniyor...");
  try {
    const api = new ApiClient(store.data.serverBaseUrl, key, store.channel);
    await api.activate();
    const r = await api.claudeMessages<{ model?: string; content?: { type: string; text?: string }[] }>({
      system: "Kısa cevap ver.",
      messages: [{ role: "user", content: "Sadece 'tamam' yaz." }],
      max_tokens: 1000,
      metadata: { conversationId: "menu-test", requestKind: "test" },
    });
    const text = r.content?.find((b) => b.type === "text")?.text ?? "";
    ok(`Claude çalışıyor (model: ${r.model ?? "?"}). Cevap: ${text.slice(0, 80)}`);
  } catch (e) {
    const err = e as { code?: string; status?: number; message: string };
    fail(`Claude isteği başarısız: ${err.code ? err.code + " " : ""}${err.status ? "(" + err.status + ") " : ""}${err.message}`);
    info("Sunucu panelinde Anthropic anahtarını ve model seçimini kontrol et.");
  }
  await pause();
}

async function licenseMenu(store: ConfigStore) {
  const current = store.licenseKey;
  if (current) info(`Mevcut lisans: ${current.slice(0, 8)}…${current.slice(-4)}`);
  const v = await input({
    message: "Lisans anahtarı (WPO-XXXX-XXXX-XXXX-XXXX, değiştirmeyeceksen boş bırak):",
    validate: (s) => s === "" || /^WPO(-[A-Z0-9]{4}){4}$/i.test(s.trim()) || "Biçim: WPO-XXXX-XXXX-XXXX-XXXX",
  });
  if (v) {
    store.licenseKey = v.trim().toUpperCase();
    store.save();
    log.audit("Lisans anahtarı değişti");
    ok("Lisans anahtarı kaydedildi.");
    await pause();
  }
}

async function updatesMenu(store: ConfigStore) {
  for (;;) {
    banner(APP_VERSION, store.channel);
    console.log(color.bold("Güncellemeler\n"));
    console.log(`  Bu sürüm              ${APP_VERSION}`);
    console.log(`  Kanal                 ${store.channel}${store.data.channelSetByUser ? "" : color.gray(" (exe'nin kanalı)")}`);
    console.log(`  Otomatik güncelleme   ${store.autoUpdate ? color.green("açık") : color.yellow("kapalı")}`);
    info("\n  Bot açıkken 6 saatte bir yeni sürüm kontrol edilir ve kendiliğinden kurulur.\n");
    const choice = await select({
      message: "İşlem:",
      choices: [
        { name: "Şimdi kontrol et ve güncelle", value: "check" },
        { name: "Kanal değiştir", value: "channel" },
        { name: `Otomatik güncellemeyi ${store.autoUpdate ? "kapat" : "aç"}`, value: "auto" },
        { name: "‹ Geri", value: "back" },
      ],
    });
    if (choice === "back") return;
    if (choice === "channel") {
      store.data.channel = (await select({
        message: "Güncelleme kanalı:",
        default: store.channel,
        choices: [
          { name: "stable (tüm müşteriler, önerilen)", value: "stable" },
          { name: "test (deneme sürümleri)", value: "test" },
        ],
      })) as "stable" | "test";
      store.data.channelSetByUser = true;
      store.save();
      log.audit("Güncelleme kanalı değişti", { channel: store.data.channel });
    }
    if (choice === "auto") {
      store.data.autoUpdate = !store.autoUpdate;
      store.save();
      log.audit("Otomatik güncelleme değişti", { autoUpdate: store.data.autoUpdate });
    }
    if (choice === "check") {
      const updated = await updateNow(store);
      if (updated) {
        if (openMenuWindow()) {
          ok("Menü yeni sürümle yeni pencerede açılıyor. Bu pencere kapanacak.");
          await Bun.sleep(1500);
        } else {
          console.log(color.yellow("\nYeni sürüm kuruldu. Exe'yi yeniden aç."));
          await pause();
        }
        process.exit(0);
      }
      await pause();
    }
  }
}

/** Menüden elle güncelleme. Kurulduysa true döner. */
async function updateNow(store: ConfigStore): Promise<boolean> {
  if (!isCompiledExe()) {
    info("Geliştirme modunda güncelleme yapılmaz.");
    return false;
  }
  info("Yeni sürüm kontrol ediliyor...");
  let u;
  try {
    u = await checkForUpdate(store.channel);
  } catch (e) {
    fail((e as Error).message);
    return false;
  }
  if (!u) {
    ok(`En güncel sürümü kullanıyorsun (${APP_VERSION}).`);
    return false;
  }
  if (!(await confirm({ message: `Yeni sürüm var: ${u.version}. Kurulsun mu?`, default: true }))) return false;
  const wasRunning = !!runningPid();
  if (wasRunning) {
    info("Bot durduruluyor...");
    await stopBackground();
  }
  try {
    await installUpdate(u);
    ok(`${u.version} kuruldu.`);
  } catch (e) {
    fail(`Güncelleme başarısız: ${(e as Error).message}`);
    if (wasRunning) await startBot();
    return false;
  }
  await startBot(); // yeni exe ile başlar
  return true;
}

async function serverMenu(store: ConfigStore) {
  const v = await input({
    message: "Sunucu adresi:",
    default: store.data.serverBaseUrl,
    validate: (s) => /^https?:\/\/.+/.test(s) || "http:// veya https:// ile başlamalı.",
  });
  store.data.serverBaseUrl = v.replace(/\/$/, "");
  store.save();
  log.audit("Sunucu adresi değişti", { url: store.data.serverBaseUrl });
}
