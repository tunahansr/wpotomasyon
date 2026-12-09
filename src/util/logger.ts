import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { paths } from "./paths";

type Level = "INFO" | "WARN" | "ERROR" | "AUDIT";

const KEEP_DAYS = 30;
let consoleEnabled = true;

export function setConsoleLogging(enabled: boolean) {
  consoleEnabled = enabled;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function write(level: Level, msg: string, data?: unknown) {
  const line =
    `${new Date().toISOString()} [${level}] ${msg}` +
    (data === undefined ? "" : ` ${safeJson(data)}`);
  if (consoleEnabled) (level === "ERROR" ? console.error : console.log)(line);
  try {
    mkdirSync(paths.logDir, { recursive: true });
    appendFileSync(join(paths.logDir, `${today()}.log`), line + "\n", "utf8");
  } catch {
    // Log yazılamıyorsa programı durdurmayalım.
  }
}

function safeJson(data: unknown) {
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

/** 30 günden eski log dosyalarını siler. */
export function pruneOldLogs() {
  try {
    const limit = Date.now() - KEEP_DAYS * 86_400_000;
    for (const f of readdirSync(paths.logDir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.log$/.exec(f);
      if (m && Date.parse(m[1]!) < limit) rmSync(join(paths.logDir, f));
    }
  } catch {
    // klasör yoksa sorun değil
  }
}

export const log = {
  info: (m: string, d?: unknown) => write("INFO", m, d),
  warn: (m: string, d?: unknown) => write("WARN", m, d),
  error: (m: string, d?: unknown) => write("ERROR", m, d),
  /** Veritabanı işlemleri gibi denetlenmesi gereken olaylar. */
  audit: (m: string, d?: unknown) => write("AUDIT", m, d),
};
