import type Anthropic from "@anthropic-ai/sdk";
import type { AuthorizedUser, DbType } from "../config/schema";
import type { DbManager } from "../db/manager";
import { log } from "../util/logger";
import { prepareImage } from "./image";
import { pickTables, type SchemaCache } from "./schemaCache";
import { llmErrorText, type LlmClient } from "./llm";

type Msg = Anthropic.Beta.BetaMessageParam;

const MAX_STEPS = 5;
const IDLE_RESET_MS = 15 * 60_000;
const MAX_HISTORY = 24;
const PENDING_TTL_MS = 10 * 60_000;
const MAX_RESULT_CHARS = 4_000;

const DIALECT: Record<DbType, string> = {
  mssql: "Microsoft SQL Server (T-SQL; satır sınırı için TOP kullan)",
  mysql: "MySQL / MariaDB (LIMIT kullan)",
  postgres: "PostgreSQL (LIMIT kullan)",
  sqlite: "SQLite (LIMIT kullan)",
};

export const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "get_schema",
    description:
      "Tablo kolonlarını getirir. `search` ile anahtar kelimeye uyan tabloları (en fazla 12) veya `tables` ile adı bilinen tabloları iste. " +
      "Tüm şemayı isteme.",
    input_schema: {
      type: "object",
      properties: {
        database: { type: "string", description: "Bağlantı adı" },
        search: { type: "string", description: "Anahtar kelimeler, ör. 'reçete stok'" },
        tables: { type: "array", items: { type: "string" }, description: "Tablo adları" },
      },
      required: ["database"],
    },
  },
  {
    name: "run_sql",
    description:
      "Tek bir SQL komutu çalıştırır. SELECT hemen çalışır. INSERT/UPDATE/DELETE çalıştırılmaz; " +
      "kullanıcıdan WhatsApp'ta ONAY istenir. DDL (CREATE/ALTER/DROP) ve çoklu komut yasaktır.",
    input_schema: {
      type: "object",
      properties: {
        database: { type: "string", description: "Bağlantı adı" },
        sql: { type: "string", description: "Tek SQL komutu" },
        summary: { type: "string", description: "Yazma işlemlerinde kullanıcıya gösterilecek kısa Türkçe açıklama" },
      },
      required: ["database", "sql"],
    },
  },
];

export interface PendingWrite {
  database: string;
  sql: string;
  summary: string;
  createdAt: number;
}

interface Conversation {
  messages: Msg[];
  lastAt: number;
}

/** JSON'a çevrilemeyen değerleri (bigint, Buffer, Date) okunur hale getirir. */
function toJson(v: unknown): string {
  return JSON.stringify(v, (_k, val) => {
    if (typeof val === "bigint") return val.toString();
    if (val && typeof val === "object" && (val as { type?: string }).type === "Buffer") return "<ikili veri>";
    if (val instanceof Uint8Array) return `<ikili veri ${val.byteLength} bayt>`;
    return val;
  });
}

export function formatRows(rows: Record<string, unknown>[], truncated: boolean): string {
  let out = rows;
  let json = toJson(out);
  let cut = truncated;
  while (json.length > MAX_RESULT_CHARS && out.length > 1) {
    out = out.slice(0, Math.max(1, Math.floor(out.length / 2)));
    json = toJson(out);
    cut = true;
  }
  const note = cut ? ` (sonuç kısaltıldı, ${out.length} satır gösteriliyor; daha dar bir sorgu yaz)` : "";
  return `${out.length} satır${note}\n${json}`;
}

export class Agent {
  private convs = new Map<string, Conversation>();
  private pending = new Map<string, PendingWrite>();
  /** Bu sorudaki boş sonuçlu sorgu sayısı (sonsuz arama döngüsünü keser). */
  private emptyCount = new Map<string, number>();

  constructor(
    private llm: LlmClient,
    private dbs: DbManager,
    private schemas?: SchemaCache,
  ) {}

  get label() {
    return this.llm.label;
  }

  reset(chatId: string) {
    this.convs.delete(chatId);
    this.pending.delete(chatId);
  }

  getPending(chatId: string): PendingWrite | null {
    const p = this.pending.get(chatId);
    if (!p) return null;
    if (Date.now() - p.createdAt > PENDING_TTL_MS) {
      this.pending.delete(chatId);
      return null;
    }
    return p;
  }

  /** Kullanıcı ONAY yazdı: bekleyen yazma işlemini çalıştır. */
  async confirm(chatId: string, user: AuthorizedUser): Promise<string> {
    const p = this.getPending(chatId);
    if (!p) return "Onay bekleyen bir işlem yok (ya da süresi doldu).";
    this.pending.delete(chatId);
    const r = await this.dbs.execute(p.database, p.sql, { by: user.phone, confirmed: true });
    const text = r.ok
      ? `✅ İşlem yapıldı. Etkilenen satır: ${r.result.affectedRows ?? "?"}`
      : `❌ İşlem yapılamadı: ${r.reason}`;
    this.note(chatId, "ONAY", text);
    return text;
  }

  cancel(chatId: string): string {
    const had = this.pending.delete(chatId);
    if (had) this.note(chatId, "İPTAL", "İşlem iptal edildi, hiçbir şey değişmedi.");
    return had ? "İşlem iptal edildi, hiçbir şey değişmedi." : "İptal edilecek bir işlem yok.";
  }

  /** Onay/iptal sonucunu konuşmaya ekler; Claude sonraki mesajda ne olduğunu bilir. */
  private note(chatId: string, userText: string, result: string) {
    const c = this.convs.get(chatId);
    if (!c) return;
    const last = c.messages[c.messages.length - 1];
    if (last?.role !== "assistant") return;
    c.messages.push({ role: "user", content: userText }, { role: "assistant", content: result });
    c.lastAt = Date.now();
  }

  /** get_schema sadece tam şeması sistem mesajına sığmayan bağlantı varsa verilir. */
  private tools(): Anthropic.Beta.BetaTool[] {
    const needSchemaTool = this.dbs.describe().some((d) => !this.schemas?.get(d.name)?.full);
    return TOOLS.filter((t) => t.name === "run_sql" || (t.name === "get_schema" && needSchemaTool));
  }

  private systemPrompt(user: AuthorizedUser) {
    const dbs = this.dbs
      .describe()
      .map((d) => {
        const head =
          `### ${d.name}: ${DIALECT[d.type]}; ${d.connected ? "bağlı" : "şu an kopuk"}; ` +
          `yetkiler: ${Object.entries(d.permissions)
            .filter(([, v]) => v)
            .map(([k]) => k)
            .join(", ") || "yok"}; en fazla ${d.maxRows} satır`;
        const sc = this.schemas?.get(d.name);
        if (!sc) return `${head}
Şema önbellekte yok: get_schema kullan.`;
        if (!sc.full)
          return (
            `${head}\nŞema büyük (${sc.tableCount} tablo). Soruyla ilgili tabloların kolonları kullanıcı mesajının sonunda ` +
            "[Şema] bölümünde verilir. Yetmezse get_schema ile `search` kullanarak bir kez ara."
          );
        return `${head}
Şema, tablo(kolon tip; "oto" = değeri veritabanı üretir):\n${sc.text}`;
      })
      .join("\n\n");
    const canWrite = user.role === "yonetici";
    // Sabit kısım önce, kullanıcıya özel satır en sonda: önbellek (prompt caching) daha iyi çalışır.
    return [
      "Sen bir işletmenin WhatsApp asistanısın. Kullanıcılar şirket veritabanları hakkında soru sorar veya işlem ister.",
      "Cevapların KISA olsun: genelde 1-3 cümle, liste gerekirse en fazla 10 madde. Selamlama, tekrar, açıklama ve öneri ekleme; sadece sorulanı cevapla.",
      "Türkçe yaz. Sadece WhatsApp biçimini kullan: *kalın* (tek yıldız), _italik_, ~üstü çizili~, `kod`, madde için '- ', numaralı liste için '1. ', alıntı için '> '. Standart Markdown kullanma: ** çift yıldız, # başlık, tablo ve [link](url) WhatsApp'ta bozuk görünür.",
      "Veritabanı şeması aşağıda hazır. Soruyu okuyunca doğrudan run_sql ile tek, doğru bir sorgu yaz; şemayı tekrar sorma. Mümkünse cevabı tek sorguda bul (JOIN, GROUP BY, alt sorgu kullan). SELECT'lerde her zaman satır sınırı koy (en fazla 20).",
      "Veriyi her zaman veritabanından al; asla tahmin etme veya uydurma. Şemada olmayan tablo veya kolon adı kullanma.",
      "Sayıları binlik ayırıcıyla yaz. Uzun listelerde ilk 10 kaydı göster ve toplamı söyle.",
      "Görsel gelirse (irsaliye, fatura, fiş vb.) önemli alanları çıkar: belge no, tarih, firma, kalemler (ürün, miktar, birim, fiyat), toplam. Okunamayan yeri uydurma, '?' yaz. Kullanıcı kaydetmek isterse şemaya göre run_sql ile INSERT öner.",
      "Bir sorgu hata verirse hatayı oku, düzeltip bir kez daha dene. Emin olmadığın durumda kullanıcıya kısa bir soru sor.",
      "Ürün, cari veya belge ararken: tek sorguda ara (birkaç OR ile), kelimenin kökünü kullan (ör. 'fındıklı' için '%fındık%'). MSSQL'de Türkçe karakter ve büyük/küçük harf farkı için `kolon COLLATE Turkish_CI_AI LIKE N'%findik%'` kullan. Arama 2 denemede de boş dönerse DAHA FAZLA DENEME: bulamadığını söyle ve kullanıcıdan stok kodunu veya tam adı iste. Boş tabloları tekrar sorgulama.",
      "Şemada \"oto\" yazan kolonları (IDENTITY, otomatik numara, hesaplanan) INSERT ve UPDATE'te ASLA yazma; değerini veritabanı verir. IDENTITY_INSERT kullanma.",
      "Yazma işlemleri (INSERT/UPDATE/DELETE) hemen çalışmaz; kullanıcı ONAY yazınca çalışır. run_sql'e her zaman kısa bir `summary` ver, cevabında ne değişeceğini bir cümleyle anlat. Personel rolündeki kullanıcılar sadece okuyabilir.",
      "",
      "Veritabanları:",
      dbs || "(tanımlı bağlantı yok)",
      "",
      `Şu an yazan kullanıcı: ${user.name} (${canWrite ? "yönetici" : "personel, sadece okuma"})`,
    ].join("\n");
  }

  private async runTool(
    chatId: string,
    user: AuthorizedUser,
    name: string,
    input: Record<string, unknown>,
  ): Promise<{ text: string; isError?: boolean }> {
    try {
      switch (name) {
        case "list_databases":
          return { text: toJson(this.dbs.describe()) };
        case "get_schema": {
          const db = String(input.database ?? "");
          const want = Array.isArray(input.tables) ? input.tables.map((t) => String(t).toLowerCase()) : null;
          const lines = this.schemas?.get(db)?.lines;
          if (!want && lines) {
            const picked = pickTables(lines, String(input.search ?? ""));
            return { text: picked.length ? picked.join("\n") : "Bu kelimelerle eşleşen tablo yok. Başka bir kelime dene veya kullanıcıya sor." };
          }
          if (want && lines) {
            const found = Object.entries(lines)
              .filter(([n]) => want.includes(n.toLowerCase()))
              .map(([, l]) => l);
            return { text: found.length ? found.join("\n") : "Bu adlarda tablo yok." };
          }
          const schema = await this.dbs.schema(db);
          const picked = want
            ? schema.filter((t) => want.includes(t.name.toLowerCase()) || want.includes(`${t.schema}.${t.name}`.toLowerCase()))
            : schema;
          const colCount = picked.reduce((n, t) => n + t.columns.length, 0);
          if (!want && colCount > 150) {
            return {
              text:
                `${picked.length} tablo var, kolonlar çok fazla. Tablo adları (kolon sayısı):\n` +
                picked.map((t) => `${t.schema ? t.schema + "." : ""}${t.name} (${t.columns.length})`).join(", ") +
                "\nİlgili tabloları `tables` ile tekrar iste.",
            };
          }
          const text = picked
            .map(
              (t) =>
                `${t.schema ? t.schema + "." : ""}${t.name}: ` +
                t.columns.map((c) => `${c.name} ${c.dataType}${c.nullable ? "" : " NOT NULL"}`).join(", "),
            )
            .join("\n");
          return { text: text || "Eşleşen tablo yok." };
        }
        case "run_sql": {
          const db = String(input.database ?? "");
          const sql = String(input.sql ?? "").trim();
          const guard = this.dbs.check(db, sql);
          if (!guard.ok) return { text: `Reddedildi: ${guard.reason}`, isError: true };
          if (guard.isWrite) {
            if (user.role !== "yonetici") return { text: "Reddedildi: bu kullanıcının yazma yetkisi yok.", isError: true };
            const autoCols = await this.dbs.autoColumnViolations(db, sql).catch(() => []);
            if (autoCols.length) {
              return {
                text: `Reddedildi: ${autoCols.join(", ")} kolonunun değerini veritabanı otomatik üretir (IDENTITY). Bu kolonu sorgudan çıkarıp tekrar yaz.`,
                isError: true,
              };
            }
            if (this.getPending(chatId)) {
              return { text: "Reddedildi: zaten onay bekleyen bir işlem var. Tek seferde bir yazma işlemi.", isError: true };
            }
            this.pending.set(chatId, {
              database: db,
              sql,
              summary: String(input.summary ?? "").trim(),
              createdAt: Date.now(),
            });
            return {
              text:
                "Bu işlem henüz ÇALIŞTIRILMADI. Kullanıcıya ne değişeceğini kısaca anlat. " +
                "Onay talimatı ve SQL mesajın altına otomatik eklenecek; sen ayrıca ONAY yazmasını isteme.",
            };
          }
          const r = await this.dbs.execute(db, sql, { by: user.phone });
          if (!r.ok) return { text: r.reason, isError: true };
          if (r.result.rows.length === 0) {
            const n = (this.emptyCount.get(chatId) ?? 0) + 1;
            this.emptyCount.set(chatId, n);
            if (n >= 3) {
              return {
                text:
                  `0 satır. Bu soruda ${n} sorgu boş döndü. Başka sorgu YAZMA: kullanıcıya aradığını bulamadığını söyle ` +
                  "ve stok kodunu, tam adını veya hangi tabloda olduğunu sor.",
              };
            }
          }
          return { text: formatRows(r.result.rows, r.result.truncated) };
        }
        default:
          return { text: `Bilinmeyen araç: ${name}`, isError: true };
      }
    } catch (e) {
      return { text: (e as Error).message, isError: true };
    }
  }

  /** Bir kullanıcı mesajını Claude ile işler ve WhatsApp'a gidecek cevabı döner. */
  async ask(chatId: string, user: AuthorizedUser, text: string, image?: Buffer): Promise<string> {
    let c = this.convs.get(chatId);
    // Görsel gelince yeni konuşma başlar: istekte tek görsel olur, maliyet ve boyut düşük kalır.
    if (!c || image || Date.now() - c.lastAt > IDLE_RESET_MS || c.messages.length > MAX_HISTORY) {
      c = { messages: [], lastAt: Date.now() };
      this.convs.set(chatId, c);
    }
    // Yeni mesaj gelince eski onay bekleyen işlem düşer.
    const dropped = this.pending.delete(chatId);
    const now = new Date().toLocaleString("tr-TR");
    if (image) {
      let img;
      try {
        img = await prepareImage(image);
      } catch (e) {
        return `Görsel okunamadı: ${(e as Error).message}`;
      }
      log.info("Görsel hazırlandı", { bytes: img.bytes });
      c.messages.push({
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: img.mediaType, data: img.base64 } },
          { type: "text", text: `[${now}] ${text || "Bu görseli incele."}` },
        ],
      });
    } else {
      const hints = this.schemas?.hintsFor(text);
      c.messages.push({ role: "user", content: `[${now}] ${text}${hints ? `\n\n[Şema]\n${hints}` : ""}` });
    }
    c.lastAt = Date.now();

    const system = this.systemPrompt(user);
    this.emptyCount.delete(chatId);
    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        // Son adımda araç kapatılır: Claude elindeki bilgiyle kısa bir cevap yazmak zorunda kalır.
        const last = step === MAX_STEPS - 1;
        if (last) {
          c.messages.push({
            role: "user",
            content: "Adım sınırı doldu. Araç kullanmadan, elindeki bilgiyle kısa cevap ver; bulamadığın kısmı söyle.",
          });
        }
        const res = await this.llm.create({
          system,
          messages: c.messages,
          tools: this.tools(),
          conversationId: user.phone,
          noTools: last,
        });
        // Tüm içerik (düşünme blokları dahil) olduğu gibi geri gönderilmeli.
        c.messages.push({ role: "assistant", content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
        log.info("Claude cevabı", {
          model: res.model,
          stop: res.stop_reason,
          in: res.usage?.input_tokens,
          out: res.usage?.output_tokens,
          cacheRead: res.usage?.cache_read_input_tokens,
          cacheWrite: res.usage?.cache_creation_input_tokens,
        });

        if (res.stop_reason === "refusal") {
          this.reset(chatId);
          return "Bu isteği işleyemiyorum. Farklı şekilde sorabilir misin?";
        }
        if (res.stop_reason === "tool_use") {
          const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
          for (const b of res.content) {
            if (b.type !== "tool_use") continue;
            const out = await this.runTool(chatId, user, b.name, (b.input ?? {}) as Record<string, unknown>);
            if (out.isError) log.warn(`Araç hatası: ${b.name}`, { input: b.input, error: out.text.slice(0, 300) });
            else log.info(`Araç: ${b.name}`, { input: b.input });
            results.push({ type: "tool_result", tool_use_id: b.id, content: out.text, is_error: out.isError });
          }
          c.messages.push({ role: "user", content: results });
          continue;
        }

        const answer = res.content
          .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        let out = answer || "(boş cevap)";
        if (res.stop_reason === "max_tokens") out += "\n\n_(Cevap uzun olduğu için kesildi.)_";
        const p = this.getPending(chatId);
        if (p) {
          out +=
            `\n\n*Onay bekleyen işlem* (${p.database})${p.summary ? `: ${p.summary}` : ""}\n` +
            "```\n" + p.sql + "\n```" + `\n\nOnaylamak için *ONAY*, vazgeçmek için *İPTAL* yaz. (10 dk geçerli)`;
        } else if (dropped) {
          out += "\n\n_(Önceki onay bekleyen işlem iptal edildi.)_";
        }
        return out;
      }
      this.reset(chatId);
      return "İstek çok fazla adım gerektirdi, durdurdum. Soruyu daha net yazar mısın?";
    } catch (e) {
      log.error("Claude isteği başarısız", { error: (e as Error).message });
      this.reset(chatId);
      return llmErrorText(e);
    }
  }
}
