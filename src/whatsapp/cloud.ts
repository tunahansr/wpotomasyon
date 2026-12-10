import type { ApiClient } from "../api/client";
import { log } from "../util/logger";
import type { MessageHandler, WhatsAppProvider } from "./types";

/**
 * Resmi WhatsApp Business Cloud API.
 * Meta'nın webhook'u merkezi sunucuya gelir; exe mesajları sunucudan uzun bekleme (long-poll)
 * ile çeker ve cevapları sunucu üzerinden gönderir. Meta erişim anahtarı exe'de bulunmaz.
 */
export class CloudProvider implements WhatsAppProvider {
  readonly kind = "cloud" as const;
  private stopped = false;
  private state = "bağlanıyor";
  private cursor: string | null = null;
  /** Son gelen mesajın kimliği (yazıyor göstergesi için). */
  private lastMessageId = new Map<string, string>();

  constructor(private api: ApiClient) {}

  status() {
    return this.state;
  }

  async start(onMessage: MessageHandler) {
    const info = await this.api.whatsappInfo();
    if (!info.configured) {
      this.state = "Business API bu lisans için tanımlanmamış (panelden ayarlanmalı)";
      throw new Error("Business API bu lisans için sunucuda tanımlanmamış.");
    }
    this.state = `bağlı (${info.displayPhoneNumber ?? "?"}${info.verifiedName ? ", " + info.verifiedName : ""})`;
    log.info(`WhatsApp Business API: ${this.state}`);
    void this.loop(onMessage);
  }

  private async loop(onMessage: MessageHandler) {
    let failures = 0;
    while (!this.stopped) {
      try {
        const r = await this.api.whatsappEvents(this.cursor);
        failures = 0;
        if (this.state.startsWith("bağlantı")) this.state = "bağlı";
        for (const ev of r.events) {
          if (ev.type !== "message" || !ev.text) continue;
          this.lastMessageId.set(ev.from, ev.id);
          try {
            await onMessage({ chatId: ev.from, phone: ev.from, name: ev.name, text: ev.text, id: ev.id });
          } catch (e) {
            log.error("Mesaj işlenemedi", { error: (e as Error).message });
          }
        }
        this.cursor = r.cursor ?? this.cursor;
      } catch (e) {
        failures++;
        const wait = Math.min(60_000, 2_000 * 2 ** Math.min(failures, 5));
        this.state = `bağlantı sorunu, ${Math.round(wait / 1000)} sn sonra tekrar`;
        log.warn(`Business API mesajları alınamadı: ${(e as Error).message}`);
        await Bun.sleep(wait);
      }
    }
  }

  async sendText(chatId: string, text: string) {
    await this.api.whatsappSend(chatId, text);
  }

  async typing(chatId: string) {
    const id = this.lastMessageId.get(chatId);
    if (id) await this.api.whatsappTyping(id).catch(() => {});
  }

  async stop() {
    this.stopped = true;
    this.state = "durdu";
  }
}
