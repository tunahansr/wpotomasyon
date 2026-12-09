import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { paths } from "../util/paths";

/**
 * Ana anahtarı korur.
 * - Windows: DPAPI, LocalMachine kapsamı. Dosya başka bilgisayara kopyalanırsa açılmaz.
 *   LocalMachine seçildi çünkü bot Windows servisi (farklı kullanıcı) olarak da çalışacak.
 * - Diğer sistemler (sadece geliştirme): anahtar ayrı bir `.masterkey` dosyasında durur.
 */

const PS_PROTECT = `
Add-Type -AssemblyName System.Security
$b = [Convert]::FromBase64String($env:WPO_DPAPI_IN)
$p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
[Convert]::ToBase64String($p)
`;

const PS_UNPROTECT = `
Add-Type -AssemblyName System.Security
$b = [Convert]::FromBase64String($env:WPO_DPAPI_IN)
$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
[Convert]::ToBase64String($p)
`;

function runPowerShell(script: string, input: Buffer): Buffer {
  // Veri komut satırında değil ortam değişkeninde taşınır.
  const r = Bun.spawnSync(
    ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { env: { ...process.env, WPO_DPAPI_IN: input.toString("base64") } },
  );
  if (r.exitCode !== 0) {
    throw new Error(`DPAPI işlemi başarısız: ${r.stderr.toString().trim()}`);
  }
  return Buffer.from(r.stdout.toString().trim(), "base64");
}

export function protectKey(key: Buffer): string {
  if (process.platform === "win32") {
    return "dpapi:" + runPowerShell(PS_PROTECT, key).toString("base64");
  }
  writeFileSync(paths.masterKeyDev, key.toString("base64"), { mode: 0o600 });
  return "devfile:";
}

export function unprotectKey(stored: string): Buffer {
  if (stored.startsWith("dpapi:")) {
    if (process.platform !== "win32") throw new Error("Bu ayar dosyası bir Windows bilgisayarda oluşturulmuş.");
    return runPowerShell(PS_UNPROTECT, Buffer.from(stored.slice(6), "base64"));
  }
  if (stored === "devfile:") {
    if (!existsSync(paths.masterKeyDev)) throw new Error(".masterkey dosyası bulunamadı.");
    return Buffer.from(readFileSync(paths.masterKeyDev, "utf8").trim(), "base64");
  }
  throw new Error("Tanınmayan anahtar biçimi.");
}
