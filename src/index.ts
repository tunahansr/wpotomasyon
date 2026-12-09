import { runSettings } from "./menu";
import { runBot } from "./runner";
import { readStatus, runningPid, startBackground, stopBackground } from "./service/control";
import { log } from "./util/logger";
import { APP_CHANNEL, APP_VERSION } from "./version";

const HELP = `WP Otomasyon ${APP_VERSION}

Kullanım:
  wpotomasyon.exe            Ayar menüsünü açar (çift tıklama)
  wpotomasyon.exe ayar       Ayar menüsünü açar
  wpotomasyon.exe baslat     Botu arka planda başlatır
  wpotomasyon.exe durdur     Arka plandaki botu durdurur
  wpotomasyon.exe durum      Botun durumunu gösterir
  wpotomasyon.exe run        Botu bu pencerede çalıştırır
  wpotomasyon.exe --version  Sürümü gösterir
`;

async function main() {
  const args = process.argv.slice(2).map((a) => a.toLowerCase());
  const cmd = args[0] ?? "";
  switch (cmd) {
    case "--version":
    case "-v":
      console.log(`${APP_VERSION} (${APP_CHANNEL})`);
      return;
    case "--help":
    case "-h":
    case "yardim":
      console.log(HELP);
      return;
    case "":
      // Çift tıklama: pencere varsa ayar menüsü, yoksa (servis/görev) bot.
      if (process.stdin.isTTY) await runSettings();
      else await runBot({ background: true });
      return;
    case "ayar":
    case "ayarlar":
    case "settings":
      await runSettings();
      return;
    case "run":
      await runBot({ background: args.includes("--background") });
      return;
    case "baslat":
    case "start": {
      const r = await startBackground();
      console.log(r.ok ? `Bot arka planda çalışıyor (PID ${r.pid}).` : `Bot başlatılamadı: ${r.error}`);
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case "durdur":
    case "stop": {
      const ok = await stopBackground();
      console.log(ok ? "Bot durduruldu." : "Bot durdurulamadı.");
      process.exitCode = ok ? 0 : 1;
      return;
    }
    case "durum":
    case "status": {
      const pid = runningPid();
      if (!pid) {
        console.log("Bot çalışmıyor.");
        return;
      }
      const s = readStatus();
      console.log(`Bot çalışıyor (PID ${pid}).`);
      if (s) console.log(JSON.stringify(s, null, 2));
      return;
    }
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((e: unknown) => {
  // Ctrl+C ile menüden çıkış
  if (e instanceof Error && e.name === "ExitPromptError") {
    console.log("\nÇıkıldı.");
    return;
  }
  log.error("Beklenmeyen hata", { error: e instanceof Error ? (e.stack ?? e.message) : String(e) });
  process.exitCode = 1;
});
