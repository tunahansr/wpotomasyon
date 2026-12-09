import { ConfigStore } from "./config/store";
import { runSettings } from "./menu";
import { runBot } from "./runner";
import { log } from "./util/logger";
import { APP_CHANNEL, APP_VERSION } from "./version";

const HELP = `WP Otomasyon ${APP_VERSION}

Kullanım:
  wpotomasyon.exe            Botu çalıştırır
  wpotomasyon.exe ayar       Şifreli ayar menüsünü açar
  wpotomasyon.exe --version  Sürümü gösterir
`;

async function main() {
  const cmd = (process.argv[2] ?? "").toLowerCase();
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
    case "ayar":
    case "ayarlar":
    case "settings":
      await runSettings();
      return;
    case "":
    case "run":
      // Çift tıklamayla ilk açılış: ayar dosyası yoksa kurulum menüsünü aç.
      if (!ConfigStore.exists() && process.stdin.isTTY) {
        console.log("Ayar dosyası bulunamadı. Kurulum menüsü açılıyor...\n");
        await runSettings();
        return;
      }
      await runBot();
      return;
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
