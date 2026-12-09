import { describe, expect, test } from "bun:test";
import { toWhatsApp } from "../src/bot/format";

describe("WhatsApp biçimi", () => {
  test("Markdown dönüştürülür", () => {
    expect(toWhatsApp("**Toplam**: 5")).toBe("*Toplam*: 5");
    expect(toWhatsApp("## Özet")).toBe("*Özet*");
    expect(toWhatsApp("* elma\n+ armut")).toBe("- elma\n- armut");
    expect(toWhatsApp("~~eski~~")).toBe("~eski~");
    expect(toWhatsApp("[site](https://a.com)")).toBe("site (https://a.com)");
  });
  test("tablo satırlara çevrilir", () => {
    expect(toWhatsApp("| Ürün | Adet |\n|---|---:|\n| Elma | 3 |")).toBe("Ürün · Adet\nElma · 3");
  });
  test("WhatsApp biçimi ve kod bloğu korunur", () => {
    expect(toWhatsApp("*kalın* _italik_\n> alıntı")).toBe("*kalın* _italik_\n> alıntı");
    expect(toWhatsApp("```\n**x** | a |\n```")).toBe("```\n**x** | a |\n```");
  });
});
