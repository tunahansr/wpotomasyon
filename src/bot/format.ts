/**
 * Claude'un yazdığı standart Markdown'ı WhatsApp biçimine çevirir.
 * WhatsApp: *kalın*, _italik_, ~üstü çizili~, ```kod```, `satır içi kod`, "- " liste, "> " alıntı.
 */
export function toWhatsApp(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  for (let line of lines) {
    if (line.trim().startsWith("```")) {
      inCode = !inCode;
      out.push(line.trim().startsWith("```") ? "```" : line);
      continue;
    }
    if (inCode) {
      out.push(line);
      continue;
    }
    // Tablo ayırıcı satırı (|---|---|) atılır, tablo satırları "a · b" olur.
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)) continue;
    if (/^\s*\|.*\|\s*$/.test(line)) {
      line = line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.trim())
        .join(" · ");
    }
    // Başlıklar kalın olur.
    const h = line.match(/^\s*#{1,6}\s+(.*)$/);
    if (h) line = `*${h[1]!.replace(/\*+/g, "")}*`;
    // Madde işaretleri
    line = line.replace(/^(\s*)[*+]\s+/, "$1- ");
    line = line
      .replace(/\*\*(.+?)\*\*/g, "*$1*")
      .replace(/__(.+?)__/g, "_$1_")
      .replace(/~~(.+?)~~/g, "~$1~")
      .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "$1 ($2)");
    out.push(line);
  }
  return out.join("\n");
}
