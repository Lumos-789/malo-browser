import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorCodeFor } from "../../src/shared/errors";
import type { Options } from "../../src/main/cli";

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.1.4",
    getAppMetrics: () => [],
  },
}));

// vi.mock 的工厂在模块求值时执行，早于测试文件顶层语句，所以可按用例改写的假实现放在 vi.hoisted 里
const stage = vi.hoisted(() => ({
  loadURL: vi.fn<(...args: unknown[]) => Promise<void>>(),
  waitFor: vi.fn<(...args: unknown[]) => Promise<void>>(),
}));

vi.mock("../../src/main/stage-window", () => ({
  createStage: () => ({
    window: { isVisible: () => false, on: () => undefined },
    view: {
      webContents: {
        loadURL: (...args: unknown[]) => stage.loadURL(...args),
      },
    },
    showMode: "hidden",
    close: () => undefined,
  }),
}));

vi.mock("../../src/main/cdp-page", () => ({
  CdpPage: class {
    constructor(_webContents: unknown) {}
    async attach(): Promise<void> {}
    detach(): void {}
    waitFor(...args: unknown[]): Promise<void> {
      return stage.waitFor(...args);
    }
  },
}));

import { explainFixtureNotReady, runPhase0 } from "../../src/main/phase0";

const FIXTURE_URL = "http://127.0.0.1:4788/index.html";
const READY_SELECTOR = "[data-demo-state='ready']";
const RAW_READY_ERROR = `E_SELECTOR_NOT_FOUND: 20000ms 内找不到可见元素 ${READY_SELECTOR}`;

let workDir: string;

beforeEach(() => {
  stage.loadURL.mockImplementation(async () => undefined);
  stage.waitFor.mockImplementation(async () => undefined);
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function recordOptions(outDir: string, patch: Partial<Options> = {}): Options {
  return {
    mode: "record",
    windowMode: "hidden",
    focusEmulation: true,
    plain: false,
    url: FIXTURE_URL,
    outDir,
    seconds: 3,
    width: 1440,
    height: 900,
    label: "unreachable",
    keepFrames: false,
    scenesRoot: path.join(outDir, "scenes"),
    showStage: false,
    autorun: null,
    directorCheck: false,
    controlApi: false,
    controlPort: 7317,
    headless: true,
    daemonPort: 7410,
    portMin: 7411,
    portMax: 7499,
    leaseTtlSeconds: 300,
    sessionIdleSeconds: 300,
    maxSessionsPerLease: 4,
    dataDir: path.join(outDir, "data"),
    ...patch,
  };
}

async function runFailure(options: Options): Promise<{ failure: unknown; evidence: Record<string, any> }> {
  const outDir = options.outDir;
  const failure = await runPhase0(options).catch((error: unknown) => error);
  const evidence = JSON.parse(await readFile(path.join(outDir, `${options.label}.evidence.json`), "utf8"));
  return { failure, evidence };
}

describe("failed --mode=record evidence", () => {
  it("opens the stage inside the failure boundary and records ERR_CONNECTION_REFUSED", async () => {
    workDir = await mkdtemp(path.join(os.tmpdir(), "malo-phase0-failure-"));
    const outDir = path.join(workDir, "evidence");
    stage.loadURL.mockRejectedValue(
      new Error("ERR_CONNECTION_REFUSED (-102) loading 'http://127.0.0.1:4788/index.html'"),
    );

    const failure = await runPhase0(recordOptions(outDir)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("net::ERR_CONNECTION_REFUSED");

    const evidencePath = path.join(outDir, "unreachable.evidence.json");
    const evidence = JSON.parse(await readFile(evidencePath, "utf8"));
    expect(evidence.schema_version).toBe(1);
    expect(evidence.kind).toBe("demo-stage-recording");
    expect(evidence.status).toBe("failed");
    expect(evidence.video).toBeNull();
    expect(evidence.scene.url).toBe(FIXTURE_URL);
    expect(evidence.run.mode).toBe("record");
    expect(evidence.steps).toEqual([]);
    expect(evidence.error).toMatchObject({
      code: "ERR_CONNECTION_REFUSED",
      step: "open-stage",
    });
    expect(evidence.error.message).toContain("页面无法连接");
    expect(evidence.artifacts).toEqual([]);
    expect(evidence.warnings[0]).toContain("no video was written");
  });
});

describe("record against a page that is not the fixture", () => {
  it("keeps the original selector error and adds why and what to do next", () => {
    const raw = new Error(RAW_READY_ERROR);

    const explained = explainFixtureNotReady(raw) as Error;

    expect(explained.message.startsWith(`${RAW_READY_ERROR}。`)).toBe(true);
    expect(explained.cause).toBe(raw);
    for (const needle of ["只认内置 fixture 页", "npm run build", "fixture 静态服务", "schemas/scene.schema.json", "--mode=app --autorun=<scene> --scenes=<dir>"]) {
      expect(explained.message, needle).toContain(needle);
    }
    // 退出码与失败证据都从报错文本里认错误码：补充的说明不能把它们带偏
    expect(errorCodeFor(explained)).toBe("E_SELECTOR_NOT_FOUND");
    expect(explained.message).not.toMatch(/ffmpeg|ffprobe|E_RECORDER/);
  });

  it("accepts a non-Error rejection the same way", () => {
    const explained = explainFixtureNotReady(RAW_READY_ERROR) as Error;

    expect(explained.message.startsWith(`${RAW_READY_ERROR}。`)).toBe(true);
    expect(explained.message).toContain("只认内置 fixture 页");
    expect(errorCodeFor(explained)).toBe("E_SELECTOR_NOT_FOUND");
  });

  for (const plain of [false, true]) {
    it(`reports the cause and the next step in stderr text and in the failure evidence (plain=${plain})`, async () => {
      workDir = await mkdtemp(path.join(os.tmpdir(), "malo-phase0-not-fixture-"));
      const outDir = path.join(workDir, "evidence");
      stage.waitFor.mockRejectedValue(new Error(RAW_READY_ERROR));

      const { failure, evidence } = await runFailure(
        recordOptions(outDir, { url: "http://127.0.0.1:17888/plain.html", plain, label: "not-fixture" }),
      );
      const message = (failure as Error).message;
      expect(stage.waitFor).toHaveBeenCalledWith(READY_SELECTOR, 20000);
      expect(message.startsWith(RAW_READY_ERROR)).toBe(true);
      expect(message).toContain("只认内置 fixture 页");
      expect(message).toContain("--mode=app --autorun=<scene> --scenes=<dir>");
      expect(evidence.status).toBe("failed");
      expect(evidence.video).toBeNull();
      expect(evidence.steps).toEqual([]);
      expect(evidence.error.code).toBe("E_SELECTOR_NOT_FOUND");
      expect(evidence.error.step).toBe("open-stage");
      expect(evidence.error.message).toContain("20000ms 内找不到可见元素 [data-demo-state='ready']");
      expect(evidence.error.message).toContain("只认内置 fixture 页");
      expect(evidence.error.message).toContain("--mode=app --autorun=<scene> --scenes=<dir>");
      expect(errorCodeFor(failure)).toBe("E_SELECTOR_NOT_FOUND");
    });
  }
});
