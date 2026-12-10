import { Jimp } from "jimp";

const MAX_SIDE = 1280;

/**
 * WhatsApp görselini Claude'a göndermeden önce küçültür (en uzun kenar 1280 px, JPEG).
 * Daha az token ve daha küçük istek demek.
 */
export async function prepareImage(data: Buffer): Promise<{ base64: string; mediaType: "image/jpeg"; bytes: number }> {
  const img = await Jimp.read(data);
  if (img.width > MAX_SIDE || img.height > MAX_SIDE) img.scaleToFit({ w: MAX_SIDE, h: MAX_SIDE });
  const out = await img.getBuffer("image/jpeg", { quality: 75 });
  return { base64: out.toString("base64"), mediaType: "image/jpeg", bytes: out.length };
}
