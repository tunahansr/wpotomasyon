import type { Agent } from "../ai/agent";
import { toWhatsApp } from "./format";
import type { SchemaCache } from "../ai/schemaCache";
import type { ConfigStore } from "../config/store";
import type { DbManager } from "../db/manager";
import { log } from "../util/logger";
import { APP_VERSION } from "../version";
import type { IncomingMessage, WhatsAppProvider } from "../whatsapp/types";

const MAX_LEN = 3500;

const HELP = [
  "*WP Otomasyon*",
  "",
  "Sorunu normal cümleyle yazabilirsin.",
  "",
  "Komutlar:",
  "/durum  Bot ve veritabanı durumu",
  "/yeni   Konuşmayı sıfırla",
  "/sema   Veritabanı şemasını yenile (yönetici)",
  "/yardim Bu mesaj",
  "",
  "Yazma işlemlerinde (ekle/güncelle/sil) önce ne yapılacağı gösterilir. *ONAY* yazınca çalışır, *İPTAL* ile vazgeçilir.",
].join("\n");

export interface BotContext {
  store: ConfigStore;
  dbs: DbManager;
  wa: WhatsAppProvider;
  /** Claude bağlantısı yoksa null. */
  agent: Agent | null;
  schemas?: SchemaCache;
}

function split(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > MAX_LEN) {
    let cut = rest.lastIndexOf("\n", MAX_LEN);
    if (cut < MAX_LEN / 2) cut = MAX_LEN;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

export async function reply(ctx: BotContext, chatId: string, text: string) {
  for (const part of split(text)) await ctx.wa.sendText(chatId, part);
}

/** Gelen her WhatsApp mesajı buradan geçer. */
export async function handleMessage(ctx: BotContext, msg: IncomingMessage) {
  if (!msg.phone && !msg.isOwner) {
    log.warn(`Numarası çözülemeyen bir kişiden mesaj geldi, yok sayıldı (${msg.chatId}).`);
    return;
  }
  const user =
    ctx.store.data.users.find((u) => u.phone === msg.phone) ??
    (msg.isOwner ? { phone: msg.phone ?? "", name: "Telefon sahibi", role: "yonetici" as const } : undefined);
  if (!user) {
    log.warn(
      `Yetkili olmayan numaradan mesaj geldi: +${msg.phone}${msg.name ? ` (${msg.name})` : ""}. ` +
        "Cevap vermesi için ayar menüsü → Yetkili WhatsApp numaraları bölümüne ekle.",
    );
    return;
  }
  log.info(`Mesaj: +${msg.phone} (${user.name}, ${user.role})`, { length: msg.text.length });

  const cmd = msg.text.trim().toLowerCase();
  if (cmd === "/yardim" || cmd === "/yardım" || cmd === "/help") {
    await reply(ctx, msg.chatId, HELP);
    return;
  }
  if (cmd === "/durum") {
    const lines = [`*WP Otomasyon ${APP_VERSION}*`, `WhatsApp: ${ctx.wa.status()}`];
    if (user.role === "yonetici") {
      for (const d of ctx.dbs.status()) lines.push(`${d.connected ? "✅" : "❌"} ${d.name} (${d.type})`);
    }
    lines.push(`Claude: ${ctx.agent ? `hazır (${ctx.agent.label})` : "kapalı (ayar menüsü → Claude bağlantısı)"}`);
    await reply(ctx, msg.chatId, lines.join("\n"));
    return;
  }

  if (cmd === "/sema" || cmd === "/şema") {
    if (user.role !== "yonetici" || !ctx.schemas) {
      await reply(ctx, msg.chatId, "Bu komut sadece yönetici içindir.");
      return;
    }
    await ctx.schemas.load(true);
    const lines = ["*Şema yenilendi*"];
    for (const [name, sc] of ctx.schemas.all()) lines.push(`- ${name}: ${sc.tableCount} tablo${sc.full ? "" : " (sadece adlar)"}`);
    await reply(ctx, msg.chatId, lines.join("\n"));
    return;
  }
  if (!ctx.agent) {
    await reply(
      ctx,
      msg.chatId,
      `Merhaba ${user.name}, mesajını aldım ✅\nClaude bağlantısı henüz açık değil. Şimdilik /durum ve /yardim komutlarını kullanabilirsin.`,
    );
    return;
  }
  if (cmd === "/yeni") {
    ctx.agent.reset(msg.chatId);
    await reply(ctx, msg.chatId, "Konuşma sıfırlandı.");
    return;
  }
  const word = cmd.replace(/[.!\s]/g, "").toLocaleLowerCase("tr-TR");
  if (ctx.agent.getPending(msg.chatId)) {
    if (word === "onay" || word === "onayla" || word === "evet") {
      if (user.role !== "yonetici") {
        await reply(ctx, msg.chatId, "Yazma işlemini sadece yönetici onaylayabilir.");
        return;
      }
      await reply(ctx, msg.chatId, await ctx.agent.confirm(msg.chatId, user));
      return;
    }
    if (word === "iptal" || word === "vazgeç" || word === "hayır") {
      await reply(ctx, msg.chatId, ctx.agent.cancel(msg.chatId));
      return;
    }
  }

  await ctx.wa.typing(msg.chatId);
  await reply(ctx, msg.chatId, toWhatsApp(await ctx.agent.ask(msg.chatId, user, msg.text, msg.image)));
}
