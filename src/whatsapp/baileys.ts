import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  isJidGroup,
  isLidUser,
  isPnUser,
  jidDecode,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from "baileys";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import pino from "pino";
import { log } from "../util/logger";
import { paths } from "../util/paths";
import type { IncomingMessage, MessageHandler, WhatsAppProvider } from "./types";

const silent = pino({ level: "silent" });

function errorCode(err: unknown): number | undefined {
  return (err as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
}

/** Oturum klasöründe eşleşmiş bir hesap var mı? */
export function sessionInfo(): { paired: boolean; me?: string } {
  const f = join(paths.sessionDir, "creds.json");
  if (!existsSync(f)) return { paired: false };
  try {
    const c = JSON.parse(readFileSync(f, "utf8")) as { registered?: boolean; me?: { id?: string } };
    const me = c.me?.id ? jidDecode(c.me.id)?.user : undefined;
    return { paired: !!c.me?.id, me };
  } catch {
    return { paired: false };
  }
}

export function clearSession() {
  rmSync(paths.sessionDir, { recursive: true, force: true });
}

function phoneOf(jid: string | null | undefined): string | null {
  if (!jid || !isPnUser(jid)) return null;
  return jidDecode(jid)?.user ?? null;
}

function textOf(m: WAMessage): string {
  const c = m.message;
  if (!c) return "";
  return (
    c.conversation ??
    c.extendedTextMessage?.text ??
    c.imageMessage?.caption ??
    c.videoMessage?.caption ??
    c.documentMessage?.caption ??
    ""
  ).trim();
}

async function createSocket() {
  const { state, saveCreds } = await useMultiFileAuthState(paths.sessionDir);
  const sock = makeWASocket({
    auth: state,
    logger: silent,
    browser: Browsers.windows("WP Otomasyon"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  sock.ev.on("creds.update", saveCreds);
  return sock;
}

/**
 * Eşleştirme (ayar menüsünde). QR veya telefon numarasıyla eşleştirme kodu.
 * Başarılı olunca oturum dosyaları `oturum/` klasörüne yazılır.
 */
export async function pairDevice(opts: {
  method: "qr" | "code";
  phone?: string;
  onQr: (qr: string) => void;
  onCode: (code: string) => void;
  onStatus: (msg: string) => void;
  timeoutMs?: number;
}): Promise<{ ok: true; me?: string } | { ok: false; error: string }> {
  const deadline = Date.now() + (opts.timeoutMs ?? 180_000);
  let codeRequested = false;

  for (let attempt = 0; attempt < 5; attempt++) {
    const sock = await createSocket();
    const result = await new Promise<"open" | "restart" | { error: string }>((resolve) => {
      const timer = setTimeout(() => resolve({ error: "Süre doldu, eşleştirme yapılmadı." }), Math.max(0, deadline - Date.now()));
      sock.ev.on("connection.update", async (u) => {
        if (u.qr) {
          if (opts.method === "qr") opts.onQr(u.qr);
          else if (!codeRequested && opts.phone) {
            codeRequested = true;
            try {
              const code = await sock.requestPairingCode(opts.phone);
              opts.onCode(code);
            } catch (e) {
              clearTimeout(timer);
              resolve({ error: `Eşleştirme kodu alınamadı: ${(e as Error).message}` });
            }
          }
        }
        if (u.connection === "open") {
          clearTimeout(timer);
          resolve("open");
        }
        if (u.connection === "close") {
          clearTimeout(timer);
          const code = errorCode(u.lastDisconnect?.error);
          // QR okutulduktan sonra WhatsApp bir kez yeniden bağlanmayı ister.
          if (code === DisconnectReason.restartRequired) resolve("restart");
          else resolve({ error: `Bağlantı kapandı (${code ?? "?"}): ${u.lastDisconnect?.error?.message ?? ""}` });
        }
      });
    });

    if (result === "restart") {
      opts.onStatus("Eşleştirildi, bağlantı tamamlanıyor...");
      sock.end(undefined);
      continue;
    }
    if (result === "open") {
      await Bun.sleep(3000); // ilk anahtar senkronu için kısa bekleme
      const me = sock.user?.id ? jidDecode(sock.user.id)?.user : undefined;
      sock.end(undefined);
      return { ok: true, me };
    }
    sock.end(undefined);
    return { ok: false, error: result.error };
  }
  return { ok: false, error: "Bağlantı tamamlanamadı." };
}

/** Botun kullandığı Baileys bağlantısı: otomatik yeniden bağlanır. */
export class BaileysProvider implements WhatsAppProvider {
  readonly kind = "baileys" as const;
  private sock: WASocket | null = null;
  private state = "bağlanıyor";
  private stopped = false;
  private retry = 0;
  private onMessage: MessageHandler | null = null;
  /** Botun kendi gönderdiği mesajların kimlikleri (kendine mesaj sohbetinde döngüyü önlemek için). */
  private sentIds = new Set<string>();

  private async resolvePhone(sock: WASocket, jid: string | null | undefined, alt: string | null | undefined) {
    const direct = phoneOf(jid) ?? phoneOf(alt);
    if (direct) return direct;
    if (jid && isLidUser(jid)) {
      try {
        const pn = await sock.signalRepository.lidMapping.getPNForLID(jid);
        return phoneOf(pn);
      } catch {
        return null;
      }
    }
    return null;
  }

  status() {
    return this.state;
  }

  async start(onMessage: MessageHandler) {
    if (!sessionInfo().paired) {
      this.state = "eşleştirilmemiş (ayar menüsünden QR ile bağla)";
      throw new Error("WhatsApp eşleştirilmemiş. Ayar menüsü → WhatsApp bağlantısı.");
    }
    this.onMessage = onMessage;
    await this.connect();
  }

  private async connect() {
    if (this.stopped) return;
    const sock = await createSocket();
    this.sock = sock;

    sock.ev.on("connection.update", (u) => {
      if (u.connection === "open") {
        this.retry = 0;
        this.state = "bağlı";
        log.info(`WhatsApp bağlandı (${jidDecode(sock.user?.id)?.user ?? "?"})`);
      }
      if (u.connection === "close") {
        const code = errorCode(u.lastDisconnect?.error);
        if (this.stopped) return;
        if (code === DisconnectReason.loggedOut) {
          this.state = "oturum kapatıldı (yeniden QR ile bağlanmak gerekiyor)";
          log.error("WhatsApp oturumu telefondan kapatıldı. Ayar menüsünden yeniden bağlan.");
          return;
        }
        if (code === DisconnectReason.connectionReplaced) {
          this.state = "başka bir yerde açıldı";
          log.error("WhatsApp oturumu başka bir programda açıldı. Bu bot bağlantıyı bıraktı.");
          return;
        }
        this.retry++;
        const wait = Math.min(60_000, 2_000 * 2 ** Math.min(this.retry, 5));
        this.state = `bağlantı koptu, ${Math.round(wait / 1000)} sn sonra tekrar denenecek`;
        log.warn(`WhatsApp bağlantısı koptu (${code ?? "?"}). ${wait / 1000} sn sonra yeniden bağlanılacak.`);
        setTimeout(() => void this.connect(), wait);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      for (const m of messages) {
        const k = m.key;
        log.info(
          `WhatsApp olayı: tür=${type} sohbet=${k.remoteJid ?? "?"}${k.remoteJidAlt ? " alt=" + k.remoteJidAlt : ""} benden=${!!k.fromMe} metin=${!!textOf(m)}${m.messageStubType ? " stub=" + m.messageStubType : ""}`,
        );
      }
      if (type !== "notify") return;
      for (const m of messages) {
        try {
          const key = m.key;
          if (!key.remoteJid) continue;
          if (isJidGroup(key.remoteJid) || key.remoteJid === "status@broadcast") continue;
          if (key.id && this.sentIds.has(key.id)) continue; // botun kendi cevabı
          const text = textOf(m);
          const doc = m.message?.documentMessage;
          const hasImage = !!m.message?.imageMessage || !!doc?.mimetype?.startsWith("image/");
          if (!text && !hasImage) continue;

          const myPhone = jidDecode(sock.user?.id)?.user ?? null;
          const myLid = sock.user?.lid ? jidDecode(sock.user.lid)?.user : null;
          const chatUser = jidDecode(key.remoteJid)?.user;
          // "Kendine mesaj" sohbeti: telefonun sahibi bota buradan yazabilir.
          const selfChat = !!chatUser && (chatUser === myPhone || chatUser === myLid);
          if (key.fromMe && !selfChat) continue;

          const phone = selfChat ? myPhone : await this.resolvePhone(sock, key.remoteJid, key.remoteJidAlt);
          log.info(
            `WhatsApp mesajı alındı: ${selfChat ? "kendine mesaj" : phone ? "+" + phone : key.remoteJid}${hasImage ? " (görsel)" : ""}`,
          );
          let image: Buffer | undefined;
          if (hasImage) {
            try {
              image = await downloadMediaMessage(m, "buffer", {}, { logger: silent, reuploadRequest: sock.updateMediaMessage });
            } catch (e) {
              log.warn(`Görsel indirilemedi: ${(e as Error).message}`);
            }
          }
          const msg: IncomingMessage = {
            chatId: key.remoteJid,
            phone,
            name: m.pushName ?? undefined,
            text,
            image,
            id: key.id ?? "",
            isOwner: selfChat,
          };
          if (!selfChat) await sock.readMessages([key]).catch(() => {});
          await this.onMessage?.(msg);
        } catch (e) {
          log.error("Mesaj işlenemedi", { error: (e as Error).message });
        }
      }
    });
  }

  async sendText(chatId: string, text: string) {
    if (!this.sock) throw new Error("WhatsApp bağlı değil.");
    const sent = await this.sock.sendMessage(chatId, { text });
    if (sent?.key.id) {
      this.sentIds.add(sent.key.id);
      if (this.sentIds.size > 500) this.sentIds.delete(this.sentIds.values().next().value!);
    }
  }

  async typing(chatId: string) {
    await this.sock?.sendPresenceUpdate("composing", chatId).catch(() => {});
  }

  async stop() {
    this.stopped = true;
    this.sock?.end(undefined);
    this.sock = null;
    this.state = "durdu";
  }
}
