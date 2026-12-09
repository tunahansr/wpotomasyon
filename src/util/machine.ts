import { createHash } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";

/** Bu bilgisayara özgü, kalıcı bir kimlik (SHA-256 hex). */
export function machineId(): string {
  let raw = "";
  if (process.platform === "win32") {
    try {
      const r = Bun.spawnSync([
        "reg",
        "query",
        "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
        "/v",
        "MachineGuid",
      ]);
      const m = /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]+)/.exec(r.stdout.toString());
      if (m) raw = m[1]!;
    } catch {
      // aşağıdaki yedeğe düş
    }
  }
  if (!raw) {
    const macs = Object.values(networkInterfaces())
      .flat()
      .filter((i) => i && !i.internal && i.mac !== "00:00:00:00:00:00")
      .map((i) => i!.mac)
      .sort();
    raw = `${hostname()}|${macs.join(",")}`;
  }
  return createHash("sha256").update(`wpotomasyon:${raw}`).digest("hex");
}

export function machineName(): string {
  return hostname();
}
