import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { checkForUpdate } from "../src/update/updater";
import { compareVersions } from "../src/update/semver";

describe("sürüm karşılaştırma", () => {
  test.each([
    ["0.1.0", "0.1.0-beta.9", 1],
    ["0.1.0-beta.10", "0.1.0-beta.9", 1],
    ["0.1.0-beta.2", "0.1.0-beta.2", 0],
    ["0.2.0-beta.1", "0.1.9", 1],
    ["1.0.0", "0.99.99", 1],
    ["0.1.0-beta.2", "0.1.0-dev.12+abc1234", -1],
    ["v0.1.1", "0.1.0", 1],
  ])("%s ? %s = %d", (a, b, r) => {
    expect(compareVersions(a, b)).toBe(r);
  });
});

describe("güncelleme seçimi", () => {
  let server: ReturnType<typeof Bun.serve>;
  const rel = (tag: string, prerelease: boolean, withAssets = true) => ({
    tag_name: tag,
    prerelease,
    draft: false,
    assets: withAssets
      ? [
          { name: "wpotomasyon.exe", browser_download_url: `https://x/${tag}/wpotomasyon.exe` },
          { name: "wpotomasyon.exe.sha256", browser_download_url: `https://x/${tag}/wpotomasyon.exe.sha256` },
        ]
      : [],
  });
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json([
          rel("v0.2.0-beta.1", true),
          rel("v0.1.1", false),
          rel("v0.3.0", false, false), // dosyası olmayan sürüm atlanır
          rel("v0.1.0", false),
        ]),
    });
    process.env.WPO_UPDATE_URL = `http://127.0.0.1:${server.port}/`;
  });
  afterAll(() => {
    server.stop(true);
    delete process.env.WPO_UPDATE_URL;
  });

  test("stable kanal beta'yı almaz", async () => {
    expect((await checkForUpdate("stable", "0.1.0"))?.version).toBe("0.1.1");
  });
  test("test kanal en yenisini alır", async () => {
    expect((await checkForUpdate("test", "0.1.0-beta.2"))?.version).toBe("0.2.0-beta.1");
  });
  test("güncel sürümde null", async () => {
    expect(await checkForUpdate("test", "0.2.0-beta.1")).toBeNull();
  });
});
