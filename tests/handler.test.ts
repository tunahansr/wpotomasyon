import { describe, expect, test } from "bun:test";
import { handleMessage, type BotContext } from "../src/bot/handler";
import { ConfigStore } from "../src/config/store";
import { emptyConfig } from "../src/config/schema";
import type { DbManager } from "../src/db/manager";
import type { WhatsAppProvider } from "../src/whatsapp/types";

function ctx(claude = false) {
  const sent: { to: string; text: string }[] = [];
  const cfg = emptyConfig();
  cfg.users.push({ phone: "905551112233", name: "Ahmet", role: "yonetici" });
  cfg.users.push({ phone: "905559998877", name: "Ayşe", role: "personel" });
  const wa: WhatsAppProvider = {
    kind: "baileys",
    start: async () => {},
    sendText: async (to, text) => void sent.push({ to, text }),
    typing: async () => {},
    stop: async () => {},
    status: () => "bağlı",
  };
  const dbs = { status: () => [{ name: "muhasebe", type: "mssql", connected: true }] } as unknown as DbManager;
  const c: BotContext = { store: new ConfigStore(cfg), dbs, wa, claudeAvailable: () => claude };
  return { c, sent };
}

const msg = (phone: string | null, text: string) => ({ chatId: `${phone}@s.whatsapp.net`, phone, text, id: "1" });

describe("mesaj işleyici", () => {
  test("yetkisiz numara yok sayılır", async () => {
    const { c, sent } = ctx();
    await handleMessage(c, msg("901112223344", "merhaba"));
    expect(sent.length).toBe(0);
  });

  test("numarası bilinmeyen gönderen yok sayılır", async () => {
    const { c, sent } = ctx();
    await handleMessage(c, msg(null, "merhaba"));
    expect(sent.length).toBe(0);
  });

  test("/durum yöneticiye veritabanlarını gösterir, personele göstermez", async () => {
    const a = ctx();
    await handleMessage(a.c, msg("905551112233", "/durum"));
    expect(a.sent[0]!.text).toContain("muhasebe");
    const b = ctx();
    await handleMessage(b.c, msg("905559998877", "/durum"));
    expect(b.sent[0]!.text).not.toContain("muhasebe");
  });

  test("normal mesaja Claude kapalıyken bilgi verilir", async () => {
    const { c, sent } = ctx(false);
    await handleMessage(c, msg("905551112233", "bugünkü siparişler"));
    expect(sent[0]!.text).toContain("Merhaba Ahmet");
  });
});

describe("telefon sahibi", () => {
  test("kendine mesaj sohbeti listede olmasa da yönetici sayılır", async () => {
    const { c, sent } = ctx();
    await handleMessage(c, { ...msg("905000000000", "/durum"), isOwner: true });
    expect(sent[0]!.text).toContain("muhasebe");
  });
});
