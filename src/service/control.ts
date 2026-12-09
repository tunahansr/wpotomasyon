import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appDir, EXE_PATH } from "../util/paths";

/**
 * Botun arka planda çalışmasını yönetir:
 * - bot.pid: çalışan botun süreç numarası (tek kopya kuralı)
 * - bot.status.json: botun 30 sn'de bir yazdığı durum bilgisi
 * - Başlat: exe kendini gizli pencereyle "run" komutuyla yeniden açar.
 * - Otomatik başlatma: Windows Görev Zamanlayıcı.
 */

const TASK_NAME = "WPOtomasyon";

export const servicePaths = {
  get pid() {
    return join(appDir(), "bot.pid");
  },
  get status() {
    return join(appDir(), "bot.status.json");
  },
};

export interface BotStatus {
  pid: number;
  version: string;
  startedAt: string;
  updatedAt: string;
  license: string;
  whatsapp: string;
  databases: { name: string; type: string; connected: boolean; error?: string }[];
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Çalışan botun PID'i, yoksa null. Eski (ölü) pid dosyasını temizler. */
export function runningPid(): number | null {
  if (!existsSync(servicePaths.pid)) return null;
  const pid = Number(readFileSync(servicePaths.pid, "utf8").trim());
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && isAlive(pid)) return pid;
  if (pid === process.pid) return pid;
  rmSync(servicePaths.pid, { force: true });
  return null;
}

/** Bot başlarken çağrılır. Başka bir kopya çalışıyorsa false döner. */
export function acquireLock(): boolean {
  const other = runningPid();
  if (other && other !== process.pid) return false;
  writeFileSync(servicePaths.pid, String(process.pid));
  return true;
}

export function releaseLock() {
  try {
    if (existsSync(servicePaths.pid) && Number(readFileSync(servicePaths.pid, "utf8")) === process.pid) {
      rmSync(servicePaths.pid, { force: true });
    }
    rmSync(servicePaths.status, { force: true });
  } catch {
    // yok say
  }
}

export function writeStatus(s: BotStatus) {
  try {
    writeFileSync(servicePaths.status, JSON.stringify(s, null, 2));
  } catch {
    // yok say
  }
}

export function readStatus(): BotStatus | null {
  try {
    return JSON.parse(readFileSync(servicePaths.status, "utf8")) as BotStatus;
  } catch {
    return null;
  }
}

function selfCommand(): { exe: string; args: string[] } {
  // Derlenmiş exe: kendisi. Geliştirme: bun + src/index.ts
  const exe = EXE_PATH;
  const isDev = /(^|[\\/])(bun|node)(\.exe)?$/i.test(exe);
  return isDev ? { exe, args: [process.argv[1] ?? "src/index.ts"] } : { exe, args: [] };
}

/** Botu arka planda (pencere olmadan) başlatır. */
export async function startBackground(): Promise<{ ok: boolean; pid?: number; error?: string }> {
  const existing = runningPid();
  if (existing) return { ok: true, pid: existing };

  const { exe, args } = selfCommand();
  const allArgs = [...args, "run", "--background"];

  if (process.platform === "win32") {
    const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const ps = `Start-Process -FilePath ${quote(exe)} -ArgumentList ${allArgs.map(quote).join(",")} -WorkingDirectory ${quote(appDir())} -WindowStyle Hidden`;
    // -EncodedCommand (UTF-16) Türkçe karakterli klasör yollarının bozulmasını önler.
    const encoded = Buffer.from(ps, "utf16le").toString("base64");
    const r = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]);
    if (r.exitCode !== 0) return { ok: false, error: r.stderr.toString().trim() };
  } else {
    const p = Bun.spawn([exe, ...allArgs], { cwd: appDir(), stdio: ["ignore", "ignore", "ignore"] });
    p.unref();
  }

  // Botun pid dosyasını yazmasını bekle
  for (let i = 0; i < 40; i++) {
    await Bun.sleep(250);
    const pid = runningPid();
    if (pid) return { ok: true, pid };
  }
  return { ok: false, error: "Bot başlamadı. Ayrıntı için log klasörüne bak." };
}

/** Ayar menüsünü (yeni exe ile) yeni bir konsol penceresinde açar. Sadece Windows. */
export function openMenuWindow(): boolean {
  if (process.platform !== "win32") return false;
  const { exe, args } = selfCommand();
  const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const ps = `Start-Process -FilePath ${quote(exe)} -ArgumentList ${[...args, "ayar"].map(quote).join(",")} -WorkingDirectory ${quote(appDir())}`;
  const encoded = Buffer.from(ps, "utf16le").toString("base64");
  return Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]).exitCode === 0;
}

export async function stopBackground(): Promise<boolean> {
  const pid = runningPid();
  if (!pid) return true;
  try {
    process.kill(pid);
  } catch {
    // zaten kapanmış olabilir
  }
  for (let i = 0; i < 20; i++) {
    await Bun.sleep(250);
    if (!isAlive(pid)) {
      rmSync(servicePaths.pid, { force: true });
      rmSync(servicePaths.status, { force: true });
      return true;
    }
  }
  return false;
}

// ───────── Windows açılışında otomatik başlatma (Görev Zamanlayıcı) ─────────

export function autostartEnabled(): boolean {
  if (process.platform !== "win32") return false;
  return Bun.spawnSync(["schtasks", "/Query", "/TN", TASK_NAME]).exitCode === 0;
}

/**
 * Önce bilgisayar açılışında SYSTEM hesabıyla (yönetici izni gerekir) dener.
 * Olmazsa bu kullanıcı oturum açınca başlayacak şekilde kurar.
 */
export function enableAutostart(): { ok: boolean; mode?: "system" | "user"; error?: string } {
  if (process.platform !== "win32") return { ok: false, error: "Sadece Windows'ta çalışır." };
  const { exe, args } = selfCommand();
  const tr = [exe, ...args, "run", "--background"].map((a) => (a.includes(" ") ? `\\"${a}\\"` : a)).join(" ");
  const asSystem = Bun.spawnSync([
    "schtasks", "/Create", "/F", "/TN", TASK_NAME, "/TR", tr, "/SC", "ONSTART", "/RU", "SYSTEM", "/RL", "HIGHEST", "/DELAY", "0001:00",
  ]);
  if (asSystem.exitCode === 0) return { ok: true, mode: "system" };
  const asUser = Bun.spawnSync(["schtasks", "/Create", "/F", "/TN", TASK_NAME, "/TR", tr, "/SC", "ONLOGON", "/RL", "LIMITED"]);
  if (asUser.exitCode === 0) return { ok: true, mode: "user" };
  return { ok: false, error: (asUser.stderr.toString() || asSystem.stderr.toString()).trim() };
}

export function disableAutostart(): boolean {
  if (process.platform !== "win32") return false;
  return Bun.spawnSync(["schtasks", "/Delete", "/F", "/TN", TASK_NAME]).exitCode === 0;
}

/** Arka planda açıldıysa konsol penceresini bırak (pencere görünmesin). */
export function detachConsole() {
  if (process.platform !== "win32") return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const k = dlopen("kernel32.dll", { FreeConsole: { args: [], returns: FFIType.i32 } });
    k.symbols.FreeConsole();
  } catch {
    // önemli değil
  }
}
