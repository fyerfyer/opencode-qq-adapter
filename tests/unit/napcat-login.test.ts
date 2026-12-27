import { mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_NAPCAT_WEBUI_URL, NapCatLoginService } from "../../src/admin/napcat-login.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "qq-napcat-login-"));
}

async function createDataDir(
  options: { webui?: string | Buffer; qrcode?: Buffer } = {},
): Promise<string> {
  const dataDir = await tempDir();
  if (options.webui !== undefined) {
    await mkdir(join(dataDir, "config"), { recursive: true });
    await writeFile(join(dataDir, "config", "webui.json"), options.webui);
  }
  if (options.qrcode !== undefined) {
    await mkdir(join(dataDir, "cache"), { recursive: true });
    await writeFile(join(dataDir, "cache", "qrcode.png"), options.qrcode);
  }
  return dataDir;
}

function serviceFor(
  dataDir: string | null,
  options: {
    webuiUrl?: string | null;
    status?: {
      connected: boolean;
      loginOk: boolean | null;
      online: boolean | null;
      selfId: number | null;
    };
  } = {},
): NapCatLoginService {
  return new NapCatLoginService({
    config: {
      napcat: {
        data_dir: dataDir,
        webui_url: options.webuiUrl ?? null,
      },
    },
    onebotStatus: () =>
      options.status ?? { connected: true, loginOk: false, online: false, selfId: 123456 },
  });
}

describe("NapCatLoginService", () => {
  it("reports unconfigured when napcat.data_dir is null", async () => {
    const snapshot = await serviceFor(null).snapshot();
    expect(snapshot).toEqual({
      configured: false,
      configuredReason: "data_dir_not_configured",
      webuiUrl: null,
      tokenAvailable: false,
      loginOk: false,
      online: false,
      connected: true,
      selfId: 123456,
      qrcodeAvailable: false,
      qrcodeVersion: null,
      qrcodeUpdatedAt: null,
    });
    expect(snapshot).not.toHaveProperty("token");
    await expect(serviceFor(null).readQrcode()).resolves.toBeNull();

    const defaults = await new NapCatLoginService({
      config: { napcat: { data_dir: null, webui_url: null } },
    }).snapshot();
    expect(defaults).toMatchObject({
      configured: false,
      connected: false,
      loginOk: null,
      online: null,
      selfId: null,
    });
  });

  it("treats a missing or malformed webui.json as not ready instead of throwing", async () => {
    const missing = await serviceFor(await createDataDir()).snapshot();
    expect(missing).toMatchObject({
      configured: true,
      configuredReason: null,
      tokenAvailable: false,
      webuiUrl: null,
      qrcodeAvailable: false,
    });

    for (const webui of [
      "{not json",
      "[]",
      JSON.stringify({ token: "" }),
      JSON.stringify({ token: 42 }),
    ]) {
      const dataDir = await createDataDir({ webui });
      const snapshot = await serviceFor(dataDir).snapshot();
      expect(snapshot).toMatchObject({
        configured: true,
        tokenAvailable: false,
        webuiUrl: null,
      });
    }
  });

  it("builds the token WebUI URL with URL encoding and supports custom base URLs", async () => {
    const token = "tok en+/=&中文";
    const dataDir = await createDataDir({
      webui: JSON.stringify({ token }),
      qrcode: Buffer.from("png-bytes"),
    });

    const defaultSnapshot = await serviceFor(dataDir).snapshot();
    expect(defaultSnapshot.tokenAvailable).toBe(true);
    expect(defaultSnapshot.webuiUrl).toBe(
      `${DEFAULT_NAPCAT_WEBUI_URL}/webui?token=${encodeURIComponent(token)}`,
    );
    expect(defaultSnapshot.webuiUrl).toContain("tok%20en%2B%2F%3D%26%E4%B8%AD%E6%96%87");
    expect(defaultSnapshot).not.toHaveProperty("token");
    expect(defaultSnapshot).toMatchObject({
      configured: true,
      configuredReason: null,
      qrcodeAvailable: true,
      loginOk: false,
      online: false,
      connected: true,
      selfId: 123456,
    });

    const customSnapshot = await serviceFor(dataDir, {
      webuiUrl: "http://127.0.0.1:6100/",
      status: { connected: true, loginOk: true, online: true, selfId: 999999 },
    }).snapshot();
    expect(customSnapshot.webuiUrl).toBe(
      `http://127.0.0.1:6100/webui?token=${encodeURIComponent(token)}`,
    );
    expect(customSnapshot).toMatchObject({ loginOk: true, online: true, selfId: 999999 });
  });

  it("reads the current qrcode bytes and changes version when mtime changes", async () => {
    const first = Buffer.from("first-qr");
    const dataDir = await createDataDir({
      webui: JSON.stringify({ token: "token" }),
      qrcode: first,
    });
    const qrcodePath = join(dataDir, "cache", "qrcode.png");
    const service = serviceFor(dataDir);

    const oldTime = new Date("2026-12-25T00:00:00.000Z");
    await utimes(qrcodePath, oldTime, oldTime);
    const firstSnapshot = await service.snapshot();
    expect(firstSnapshot.qrcodeAvailable).toBe(true);
    expect(firstSnapshot.qrcodeVersion).not.toBeNull();
    expect(firstSnapshot.qrcodeUpdatedAt).toBe(oldTime.getTime());
    const firstQrcode = await service.readQrcode();
    expect(firstQrcode?.data.equals(first)).toBe(true);
    expect(firstQrcode?.version).toBe(firstSnapshot.qrcodeVersion);
    expect(firstQrcode?.updatedAt).toBe(oldTime.getTime());

    const second = Buffer.from("second-qr");
    await writeFile(qrcodePath, second);
    const newTime = new Date("2026-12-25T00:00:05.000Z");
    await utimes(qrcodePath, newTime, newTime);
    const secondSnapshot = await service.snapshot();
    expect(secondSnapshot.qrcodeVersion).not.toBe(firstSnapshot.qrcodeVersion);
    expect(secondSnapshot.qrcodeUpdatedAt).toBe(newTime.getTime());
    const secondQrcode = await service.readQrcode();
    expect(secondQrcode?.data.equals(second)).toBe(true);
    expect(secondQrcode?.version).toBe(secondSnapshot.qrcodeVersion);
  });

  it("reports qrcode unavailable when cache/qrcode.png is missing", async () => {
    const dataDir = await createDataDir({
      webui: JSON.stringify({ token: "token" }),
    });
    const service = serviceFor(dataDir);
    const snapshot = await service.snapshot();
    expect(snapshot).toMatchObject({
      configured: true,
      tokenAvailable: true,
      qrcodeAvailable: false,
      qrcodeVersion: null,
      qrcodeUpdatedAt: null,
    });
    await expect(service.readQrcode()).resolves.toBeNull();
  });

  it("reads webui.json and qrcode.png from the fixed data_dir layout", async () => {
    const dataDir = await createDataDir({
      webui: JSON.stringify({ token: "fixed-layout" }),
    });
    const qrcode = await readFile(join(process.cwd(), "tests/fixtures/red.png"));
    await mkdir(join(dataDir, "cache"), { recursive: true });
    await writeFile(join(dataDir, "cache", "qrcode.png"), qrcode);
    const service = serviceFor(dataDir);
    const snapshot = await service.snapshot();
    expect(snapshot.webuiUrl).toContain("token=fixed-layout");
    const result = await service.readQrcode();
    expect(result?.data.equals(qrcode)).toBe(true);
  });
});
