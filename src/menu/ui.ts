/** Konsol renkleri ve küçük yardımcılar. */
const c = (code: number) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;

export const color = {
  cyan: c(36),
  green: c(32),
  red: c(31),
  yellow: c(33),
  gray: c(90),
  bold: c(1),
};

export function banner(version: string, channel: string) {
  console.clear();
  console.log(
    color.cyan(
      [
        "╔══════════════════════════════════════════════╗",
        "║        WP OTOMASYON  ·  AYAR MENÜSÜ          ║",
        "╚══════════════════════════════════════════════╝",
      ].join("\n"),
    ),
  );
  console.log(color.gray(`  Sürüm ${version} · kanal: ${channel}\n`));
}

export function ok(msg: string) {
  console.log(color.green("✔ " + msg));
}

export function fail(msg: string) {
  console.log(color.red("✖ " + msg));
}

export function info(msg: string) {
  console.log(color.gray(msg));
}

export async function pause() {
  const { input } = await import("@inquirer/prompts");
  await input({ message: color.gray("Devam etmek için Enter'a bas") });
}
