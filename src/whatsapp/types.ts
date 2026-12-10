export interface IncomingMessage {
  /** Mesajın geldiği sohbet (cevap buraya gönderilir). */
  chatId: string;
  /** Gönderenin telefon numarası, sadece rakam. Bilinemiyorsa null. */
  phone: string | null;
  name?: string;
  text: string;
  /** Gönderilen görsel (varsa). Ham bayt. */
  image?: Buffer;
  id: string;
  /** Telefonun sahibi "kendine mesaj" sohbetinden yazdı (yönetici sayılır). */
  isOwner?: boolean;
}

export type MessageHandler = (msg: IncomingMessage) => Promise<void>;

export interface WhatsAppProvider {
  readonly kind: "baileys" | "cloud";
  start(onMessage: MessageHandler): Promise<void>;
  sendText(chatId: string, text: string): Promise<void>;
  /** "yazıyor..." göstergesi (desteklenmiyorsa bir şey yapmaz). */
  typing(chatId: string): Promise<void>;
  stop(): Promise<void>;
  /** İnsan okunur durum. */
  status(): string;
}
