/**
 * Uçtan uca duman testi: sahte sunucu + derlenmiş exe ile arka plan çalışmayı dener.
 *   bun run scripts/e2e-service.ts dist/wpotomasyon.exe
 */
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const exeSrc = resolve(process.argv[2] ?? "dist/wpotomasyon.exe");
const dir = mkdtempSync(join(tmpdir(), "wpo-e2e-ŞĞÜ İçö "));
const exe = join(dir, basename(exeSrc));
copyFileSync(exeSrc, exe);

const server = Bun.serve({
  port: 0,
  fetch(req) {
    const p = new URL(req.url).pathname;
    if (p.endsWith("/license/activate"))
      return Response.json({
        ok: true,
        token: "t",
        tokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        license: { customerName: "E2E", plan: "test", expiresAt: "2030-01-01T00:00:00Z", limits: { monthlyRequests: 1, monthlyTokens: 1 } },
      });
    if (p.endsWith("/license/heartbeat"))
      return Response.json({ ok: true, active: true, message: null, usage: { monthRequests: 0, monthTokens: 0 }, latest: {} });
    return new Response("yok", { status: 404 });
  },
});

process.env.WPO_HOME = dir;
const { ConfigStore } = await import("../src/config/store");
const s = ConfigStore.load();
s.licenseKey = "WPO-AAAA-BBBB-CCCC-DDDD";
s.data.serverBaseUrl = `http://127.0.0.1:${server.port}/api/v1`;
s.save();
delete process.env.WPO_HOME;

async function run(...args: string[]) {
  const p = Bun.spawn([exe, ...args], { cwd: dir, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  await p.exited;
  console.log(`> ${basename(exe)} ${args.join(" ")}\n${out.trim()}\n`);
  return out;
}

function check(cond: boolean, msg: string) {
  if (!cond) {
    console.error("BAŞARISIZ: " + msg);
    try {
      console.error(readFileSync(join(dir, "log", `${new Date().toISOString().slice(0, 10)}.log`), "utf8"));
    } catch {}
    process.exit(1);
  }
  console.log("✔ " + msg);
}

check((await run("durum")).includes("çalışmıyor"), "başta bot çalışmıyor");
check((await run("baslat")).includes("arka planda çalışıyor"), "bot arka planda başladı");
await Bun.sleep(1500);
const st = await run("durum");
check(st.includes("çalışıyor (PID") && st.includes("E2E"), "durum: çalışıyor ve lisans geçerli");
check((await run("run")).includes("zaten çalışıyor"), "ikinci kopya açılmadı");
check((await run("durdur")).includes("durduruldu"), "bot durduruldu");
check((await run("durum")).includes("çalışmıyor"), "sonda bot çalışmıyor");
server.stop(true);
console.log("Tüm adımlar geçti.");
