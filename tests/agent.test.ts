import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Agent, formatRows } from "../src/ai/agent";
import { SchemaCache, compactSchema } from "../src/ai/schemaCache";
import type { LlmClient, LlmRequest } from "../src/ai/llm";
import { handleMessage, type BotContext } from "../src/bot/handler";
import { emptyConfig, DEFAULT_PERMISSIONS } from "../src/config/schema";
import { ConfigStore } from "../src/config/store";
import { DbManager } from "../src/db/manager";
import type { WhatsAppProvider } from "../src/whatsapp/types";

type Step = (req: LlmRequest) => Partial<Anthropic.Beta.BetaMessage>;

/** Sırayla önceden yazılmış cevaplar veren sahte Claude. */
class FakeLlm implements LlmClient {
  label = "sahte";
  calls: LlmRequest[] = [];
  constructor(private steps: Step[]) {}
  async create(req: LlmRequest) {
    this.calls.push(structuredClone(req));
    const step = this.steps.shift();
    if (!step) throw new Error("beklenmeyen çağrı");
    return { usage: { input_tokens: 1, output_tokens: 1 }, ...step(req) } as Anthropic.Beta.BetaMessage;
  }
}

const toolUse = (id: string, name: string, input: unknown): Step => () => ({
  stop_reason: "tool_use",
  content: [{ type: "tool_use", id, name, input } as Anthropic.Beta.BetaToolUseBlock],
});
const say = (text: string): Step => () => ({
  stop_reason: "end_turn",
  content: [{ type: "text", text, citations: null } as Anthropic.Beta.BetaTextBlock],
});

let dir: string;
let file: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wpo-agent-"));
  process.env.WPO_HOME = dir;
  file = join(dir, "test.db");
  const db = new Database(file);
  db.exec("CREATE TABLE siparis (id INTEGER PRIMARY KEY, musteri TEXT, tutar REAL, durum TEXT)");
  db.exec("INSERT INTO siparis VALUES (1,'Ali',100,'acik'),(2,'Veli',250.5,'acik'),(3,'Can',80,'kapali')");
  db.close();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function setup(steps: Step[], perms = { ...DEFAULT_PERMISSIONS, update: true }) {
  const cfg = emptyConfig();
  cfg.users.push({ phone: "905551112233", name: "Ahmet", role: "yonetici" });
  cfg.users.push({ phone: "905559998877", name: "Ayşe", role: "personel" });
  cfg.databases.push({
    id: "1",
    name: "satis",
    type: "sqlite",
    filePath: file,
    permissions: perms,
    allowedTables: [],
    hiddenColumns: [],
    maxRows: 100,
    timeoutSec: 5,
  });
  const store = new ConfigStore(cfg);
  const dbs = new DbManager(store);
  await dbs.connectAll();
  const llm = new FakeLlm(steps);
  const schemas = new SchemaCache(dbs);
  await schemas.load(true);
  const sent: string[] = [];
  const wa: WhatsAppProvider = {
    kind: "baileys",
    start: async () => {},
    sendText: async (_to, text) => void sent.push(text),
    typing: async () => {},
    stop: async () => {},
    status: () => "bağlı",
  };
  const ctx: BotContext = { store, dbs, wa, agent: new Agent(llm, dbs, schemas), schemas };
  const send = (phone: string, text: string, image?: Buffer) =>
    handleMessage(ctx, { chatId: `${phone}@s.whatsapp.net`, phone, text, image, id: "x" });
  return { llm, sent, send, dbs };
}

describe("Claude ajanı", () => {
  test("şema sistem mesajında hazır, tek sorguda cevap", async () => {
    const { llm, sent, send, dbs } = await setup([
      toolUse("t1", "run_sql", { database: "satis", sql: "SELECT COUNT(*) AS n FROM siparis WHERE durum = 'acik'" }),
      say("*2* açık sipariş var."),
    ]);
    await send("905551112233", "kaç açık sipariş var");
    expect(sent.at(-1)).toBe("*2* açık sipariş var.");
    expect(llm.calls[0]!.system).toContain("siparis(id integer oto, musteri text, tutar real, durum text)");
    expect(llm.calls[0]!.tools.map((t) => t.name)).toEqual(["run_sql"]);
    expect(JSON.stringify(llm.calls[1]!.messages.at(-1))).toContain('\\"n\\":2');
    expect(llm.calls.length).toBe(2);
    await dbs.closeAll();
  });

  test("şema diske kaydedilir ve /sema ile yenilenir", async () => {
    const { sent, send, dbs } = await setup([]);
    expect(existsSync(join(dir, "onbellek", "sema-satis.json"))).toBe(true);
    await send("905551112233", "/sema");
    expect(sent.at(-1)).toContain("satis: 1 tablo");
    await dbs.closeAll();
  });

  test("şema kısa biçimde yazılır", () => {
    expect(
      compactSchema([{ schema: "dbo", name: "a", columns: [{ name: "x", dataType: "nvarchar(50)", nullable: true }] }]),
    ).toBe("a(x nvarchar)");
  });

  test("yazma işlemi ONAY gelmeden çalışmaz, ONAY ile çalışır", async () => {
    const { sent, send, dbs } = await setup([
      toolUse("t1", "run_sql", {
        database: "satis",
        sql: "UPDATE siparis SET durum = 'kapali' WHERE id = 1",
        summary: "1 numaralı sipariş kapatılacak",
      }),
      say("1 numaralı siparişi kapatacağım."),
    ]);
    await send("905551112233", "1 nolu siparişi kapat");
    expect(sent.at(-1)).toContain("*ONAY*");
    expect(sent.at(-1)).toContain("UPDATE siparis");
    const before = new Database(file, { readonly: true });
    expect(before.query("SELECT durum FROM siparis WHERE id=1").get()).toEqual({ durum: "acik" });
    before.close();

    await send("905551112233", "Onay");
    expect(sent.at(-1)).toContain("Etkilenen satır: 1");
    const after = new Database(file, { readonly: true });
    expect(after.query("SELECT durum FROM siparis WHERE id=1").get()).toEqual({ durum: "kapali" });
    after.close();
    await dbs.closeAll();
  });

  test("İPTAL bekleyen işlemi siler", async () => {
    const { sent, send, dbs } = await setup([
      toolUse("t1", "run_sql", { database: "satis", sql: "UPDATE siparis SET tutar = 0 WHERE id = 2" }),
      say("Tutarı sıfırlayacağım."),
    ]);
    await send("905551112233", "2 nolu tutarı sıfırla");
    await send("905551112233", "iptal");
    expect(sent.at(-1)).toContain("iptal edildi");
    await send("905551112233", "onay");
    // Bekleyen işlem yok, mesaj Claude'a gider; sahte Claude'un adımı kalmadığı için hata metni döner.
    const db = new Database(file, { readonly: true });
    expect(db.query("SELECT tutar FROM siparis WHERE id=2").get()).toEqual({ tutar: 250.5 });
    db.close();
    await dbs.closeAll();
  });

  test("personel yazma yapamaz", async () => {
    const { llm, send, dbs } = await setup([
      toolUse("t1", "run_sql", { database: "satis", sql: "UPDATE siparis SET tutar = 1 WHERE id = 3" }),
      say("Yetkin yok."),
    ]);
    await send("905559998877", "3'ü sil");
    expect(JSON.stringify(llm.calls[1]!.messages.at(-1))).toContain("yazma yetkisi yok");
    await dbs.closeAll();
  });

  test("DDL reddedilir", async () => {
    const { llm, send, dbs } = await setup([
      toolUse("t1", "run_sql", { database: "satis", sql: "DROP TABLE siparis" }),
      say("Yapamam."),
    ]);
    await send("905551112233", "tabloyu sil");
    expect(JSON.stringify(llm.calls[1]!.messages.at(-1))).toContain("Reddedildi");
    await dbs.closeAll();
  });

  test("görsel küçültülüp Claude'a gönderilir", async () => {
    const { Jimp } = await import("jimp");
    const big = await new Jimp({ width: 3000, height: 2000, color: 0xffffffff }).getBuffer("image/jpeg");
    const { llm, sent, send, dbs } = await setup([say("İrsaliye no: 123")]);
    await send("905551112233", "", big);
    expect(sent.at(-1)).toBe("İrsaliye no: 123");
    const content = llm.calls[0]!.messages[0]!.content as Anthropic.Beta.BetaContentBlockParam[];
    expect(content[0]!.type).toBe("image");
    const data = (content[0] as Anthropic.Beta.BetaImageBlockParam).source as { data: string };
    const img = await Jimp.read(Buffer.from(data.data, "base64"));
    expect(Math.max(img.width, img.height)).toBe(1280);
    await dbs.closeAll();
  });

  test("adım sınırında araçsız son cevap istenir", async () => {
    const loop = Array.from({ length: 4 }, (_, i) =>
      toolUse(`t${i}`, "run_sql", { database: "satis", sql: "SELECT yok FROM siparis" }),
    );
    const { llm, sent, send, dbs } = await setup([...loop, say("Kolon bulunamadı.")]);
    await send("905551112233", "zor soru");
    expect(sent.at(-1)).toBe("Kolon bulunamadı.");
    expect(llm.calls.length).toBe(5);
    expect(llm.calls[4]!.noTools).toBe(true);
    expect(llm.calls[3]!.noTools).toBe(false);
    await dbs.closeAll();
  });

  test("3 boş sonuçtan sonra Claude'a aramayı bırakması söylenir", async () => {
    const q = (i: number) => toolUse(`e${i}`, "run_sql", { database: "satis", sql: `SELECT id FROM siparis WHERE musteri = 'yok${i}'` });
    const { llm, send, dbs } = await setup([q(1), q(2), q(3), say("Bulamadım, stok kodunu yazar mısın?")]);
    await send("905551112233", "uslu fındık reçetesi");
    expect(JSON.stringify(llm.calls[2]!.messages.at(-1))).not.toContain("YAZMA");
    expect(JSON.stringify(llm.calls[3]!.messages.at(-1))).toContain("Başka sorgu YAZMA");
    await dbs.closeAll();
  });

  test("IDENTITY kolonuna INSERT onaydan önce reddedilir", async () => {
    const { llm, sent, send, dbs } = await setup(
      [
        toolUse("t1", "run_sql", { database: "satis", sql: "INSERT INTO siparis (id, musteri, tutar, durum) VALUES (9, 'Ece', 10, 'acik')" }),
        toolUse("t2", "run_sql", { database: "satis", sql: "INSERT INTO siparis (musteri, tutar, durum) VALUES ('Ece', 10, 'acik')" }),
        say("Kayıt eklenecek."),
      ],
      { ...DEFAULT_PERMISSIONS, insert: true },
    );
    await send("905551112233", "Ece için 10 TL sipariş ekle");
    expect(JSON.stringify(llm.calls[1]!.messages.at(-1))).toContain("otomatik üretir");
    expect(sent.at(-1)).toContain("*ONAY*");
    expect(sent.at(-1)).not.toContain("(id,");
    await dbs.closeAll();
  });

  test("büyük sonuç kısaltılır", () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({ id: i, ad: "x".repeat(20) }));
    const out = formatRows(rows, false);
    expect(out.length).toBeLessThan(5_000);
    expect(out).toContain("kısaltıldı");
  });
});
