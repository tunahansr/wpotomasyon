/**
 * Exe derleme.
 *   bun run scripts/build.ts --target bun-windows-x64 --version 1.2.0 --channel stable
 * Sürüm verilmezse package.json'daki sürüm + "-dev" kullanılır.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    target: { type: "string" },
    version: { type: "string" },
    channel: { type: "string", default: "test" },
    outfile: { type: "string" },
  },
});

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
const version = values.version ?? `${pkg.version}-dev`;
const channel = values.channel === "stable" ? "stable" : "test";
const isWindows = (values.target ?? process.platform).includes("windows") || process.platform === "win32";
const outfile = values.outfile ?? `dist/wpotomasyon${isWindows ? ".exe" : ""}`;

mkdirSync(outfile.replace(/[\\/][^\\/]*$/, "") || ".", { recursive: true });

const args = [
  "build",
  "src/index.ts",
  "--compile",
  "--minify",
  `--define`,
  `__APP_VERSION__=${JSON.stringify(version)}`,
  `--define`,
  `__APP_CHANNEL__=${JSON.stringify(channel)}`,
  "--outfile",
  outfile,
];
if (values.target) args.push(`--target=${values.target}`);

console.log(`Derleniyor: ${version} (${channel}) → ${outfile}`);
const r = Bun.spawnSync(["bun", ...args], { stdout: "inherit", stderr: "inherit" });
if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);

const sha = createHash("sha256").update(readFileSync(outfile)).digest("hex");
writeFileSync(`${outfile}.sha256`, `${sha}  ${outfile.split("/").pop()}\n`);
console.log(`SHA-256: ${sha}`);
