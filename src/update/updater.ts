import { createHash } from "node:crypto";
import { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { log } from "../util/logger";
import { EXE_PATH } from "../util/paths";
import { APP_VERSION } from "../version";
import { compareVersions } from "./semver";

/**
 * Otomatik güncelleme.
 * Kaynak: GitHub Releases (public repo). İleride sunucudaki /updates/latest kullanılabilir.
 * - stable kanal: sadece normal sürümler
 * - test kanal: ön sürümler (beta) dahil hepsi
 */

const DEFAULT_RELEASES_URL = "https://api.github.com/repos/tunahansr/wpotomasyon/releases?per_page=30";
const EXE_ASSET = "wpotomasyon.exe";

interface GhAsset {
  name: string;
  browser_download_url: string;
}
interface GhRelease {
  tag_name: string;
  prerelease: boolean;
  draft: boolean;
  body?: string;
  assets: GhAsset[];
}

export interface UpdateInfo {
  version: string;
  exeUrl: string;
  shaUrl: string;
  notes: string;
}

function releasesUrl() {
  return process.env.WPO_UPDATE_URL ?? DEFAULT_RELEASES_URL;
}

/** Derlenmiş exe mi? (geliştirme modunda güncelleme yapılmaz) */
export function isCompiledExe(): boolean {
  return !/(^|[\\/])(bun|node)(\.exe)?$/i.test(EXE_PATH);
}

export async function checkForUpdate(channel: "stable" | "test", current = APP_VERSION): Promise<UpdateInfo | null> {
  const res = await fetch(releasesUrl(), {
    headers: { accept: "application/vnd.github+json", "user-agent": `wpotomasyon/${current}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Sürüm listesi alınamadı (HTTP ${res.status})`);
  const releases = (await res.json()) as GhRelease[];
  let best: UpdateInfo | null = null;
  for (const r of releases) {
    if (r.draft) continue;
    if (channel === "stable" && r.prerelease) continue;
    const version = r.tag_name.replace(/^v/, "");
    const exe = r.assets.find((a) => a.name === EXE_ASSET);
    const sha = r.assets.find((a) => a.name === `${EXE_ASSET}.sha256`);
    if (!exe || !sha) continue;
    if (compareVersions(version, current) <= 0) continue;
    if (!best || compareVersions(version, best.version) > 0) {
      best = { version, exeUrl: exe.browser_download_url, shaUrl: sha.browser_download_url, notes: r.body ?? "" };
    }
  }
  return best;
}

async function download(url: string): Promise<Buffer> {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok) throw new Error(`İndirme başarısız (HTTP ${res.status}): ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Yeni exe'yi indirir, SHA-256 ile doğrular ve çalışan exe'nin yerine koyar.
 * Windows çalışan exe'nin üzerine yazmaya izin vermez ama adını değiştirmeye izin verir:
 * mevcut exe → .old, yeni exe → asıl ad. .old bir sonraki açılışta silinir.
 * Dönüş: yeni exe'nin yolu.
 */
export async function installUpdate(u: UpdateInfo): Promise<string> {
  if (!isCompiledExe()) throw new Error("Geliştirme modunda güncelleme yapılmaz.");
  const exePath = EXE_PATH;
  const dir = dirname(exePath);
  const newPath = join(dir, basename(exePath) + ".new");
  // Her güncellemede farklı ad: önceki .old hâlâ kullanımdaysa (açık kalan eski pencere) silinemese de sorun olmaz.
  const oldPath = join(dir, `${basename(exePath)}.${Date.now()}.old`);

  log.info(`Güncelleme indiriliyor: ${APP_VERSION} → ${u.version}`);
  const [bin, shaText] = await Promise.all([download(u.exeUrl), download(u.shaUrl).then((b) => b.toString("utf8"))]);
  const expected = shaText.trim().split(/\s+/)[0]!.toLowerCase();
  const actual = createHash("sha256").update(bin).digest("hex");
  if (!/^[0-9a-f]{64}$/.test(expected) || expected !== actual) {
    throw new Error("İndirilen dosyanın SHA-256 değeri tutmuyor. Güncelleme iptal edildi.");
  }

  cleanupOldExe();
  writeFileSync(newPath, bin, { mode: 0o755 });
  renameSync(exePath, oldPath);
  try {
    renameSync(newPath, exePath);
  } catch (e) {
    renameSync(oldPath, exePath); // geri al
    throw e;
  }
  log.audit("Güncelleme kuruldu", { from: APP_VERSION, to: u.version });
  return exePath;
}

/** Önceki güncellemelerden kalan .old/.new dosyalarını siler. Silinemeyen (kullanımdaki) dosya atlanır. */
export function cleanupOldExe() {
  if (!isCompiledExe()) return;
  const dir = dirname(EXE_PATH);
  const base = basename(EXE_PATH).toLowerCase();
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const l = n.toLowerCase();
    if (!l.startsWith(base + ".") || !(l.endsWith(".old") || l.endsWith(".new"))) continue;
    try {
      rmSync(join(dir, n), { force: true });
    } catch {
      // eski süreç hâlâ açık olabilir; sonraki açılışta tekrar denenir
    }
  }
}
