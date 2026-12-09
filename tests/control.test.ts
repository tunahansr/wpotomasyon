import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock, releaseLock, runningPid, servicePaths } from "../src/service/control";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wpo-c-"));
  process.env.WPO_HOME = dir;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("tek kopya kilidi", () => {
  test("ölü pid dosyası temizlenir", () => {
    writeFileSync(servicePaths.pid, "999999");
    expect(runningPid()).toBeNull();
  });

  test("kilit alınır ve bırakılır", () => {
    expect(acquireLock()).toBe(true);
    expect(runningPid()).toBe(process.pid);
    releaseLock();
    expect(runningPid()).toBeNull();
  });

  test("başka canlı süreç varsa kilit alınamaz", () => {
    const p = Bun.spawn(["sleep", "5"]);
    writeFileSync(servicePaths.pid, String(p.pid));
    expect(acquireLock()).toBe(false);
    p.kill();
  });
});
