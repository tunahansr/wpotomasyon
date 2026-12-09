/**
 * Uçtan uca güncelleme testi.
 *   bun run scripts/e2e-update.ts <eski-exe> <yeni-exe> <yeni-sürüm>
 * 1) "guncelle" komutu exe'yi yeni sürümle değiştirmeli.
 * 2) Arka planda çalışan bot yeni sürümü kendisi kurup yeni exe ile yeniden başlamalı.
 */
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [oldExe, newExe, newVersion] = process.argv.slice(2).map((a, i) => (i < 2 ? resolve(a) : a)) as [string, string, string];
const win = process.platform === "win32";
const name = win ? "wpotomasyon.exe" : "wpotomasyon";
const newBin = readFileSync(newExe);
const sha = createHash("sha256").update(newBin).digest("hex");

const server = Bun.serve({
  port: 0,
  fetch(req): Response {
    const u = new URL(req.url);
    const base: string = `${u.protocol}//${u.host}`;
    if (u.pathname === "/releases")
      return Response.json([
        {
          tag_name: `v${newVersion}`,
          prerelease: newVersion.includes("-"),
          draft: false,
          assets: [
            { name: "wpotomasyon.exe", browser_download_url: `${base}/dl/exe` },
            { name: "wpotomasyon.exe.sha256", browser_download_url: `${base}/dl/sha` },
          ],
        },
      ]);
    if (u.pathname === "/dl/exe") return new Response(newBin);
    if (u.pathname === "/dl/sha") return new Response(`${sha}  wpotomasyon.exe\n`);
    return new Response("yok", { status: 404 });
  },
});
const env = {
  ...process.env,
  WPO_UPDATE_URL: `http://127.0.0.1:${server.port}/releases`,
  WPO_UPDATE_FIRST_DELAY_MS: "2000",
};

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "wpo-up-ŞĞÜ İçö "));
  const exe = join(dir, name);
  copyFileSync(oldExe, exe);
  return { dir, exe };
}

async function run(exe: string, dir: string, ...args: string[]) {
  const p = Bun.spawn([exe, ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  await p.exited;
  console.log(`> ${args.join(" ")}\n${out.trim()}\n`);
  return out;
}

function check(cond: boolean, msg: string, dir?: string) {
  if (!cond) {
    console.error("BAŞARISIZ: " + msg);
    if (dir) {
      try {
        console.error(readFileSync(join(dir, "log", `${new Date().toISOString().slice(0, 10)}.log`), "utf8"));
      } catch {}
    }
    process.exit(1);
  }
  console.log("✔ " + msg);
}

// 1) Elle güncelleme
{
  const { dir, exe } = fresh();
  const before = await run(exe, dir, "--version");
  check(!before.includes(newVersion), "başlangıçta eski sürüm");
  check((await run(exe, dir, "guncelle")).includes(`→ ${newVersion}`), "guncelle komutu yeni sürümü kurdu");
  check((await run(exe, dir, "--version")).includes(newVersion), "exe artık yeni sürüm");
  check((await run(exe, dir, "guncelle")).includes("En güncel"), "ikinci kontrolde güncel");
}

// 2) Arka plandaki botun kendini güncellemesi
{
  const { dir, exe } = fresh();
  // Boş bir ayar dosyası (test kanalı lisanssız çalışır)
  process.env.WPO_HOME = dir;
  const { ConfigStore } = await import("../src/config/store");
  ConfigStore.load().save();
  delete process.env.WPO_HOME;
  check((await run(exe, dir, "baslat")).includes("arka planda çalışıyor"), "eski sürüm bot başladı", dir);
  let ok = false;
  for (let i = 0; i < 60 && !ok; i++) {
    await Bun.sleep(1000);
    try {
      const st = JSON.parse(readFileSync(join(dir, "bot.status.json"), "utf8")) as { version: string };
      ok = st.version === newVersion;
    } catch {}
  }
  check(ok, "bot kendini güncelledi ve yeni sürümle yeniden başladı", dir);
  check((await run(exe, dir, "durdur")).includes("durduruldu"), "yeni sürüm bot durduruldu", dir);
}

server.stop(true);
console.log("Tüm adımlar geçti.");
