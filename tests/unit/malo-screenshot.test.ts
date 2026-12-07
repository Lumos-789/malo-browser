import { afterEach, describe, expect, it, vi } from "vitest";
import { DemoError } from "../../src/shared/errors";
import { observePage } from "../../src/main/malo/observation";
import { captureScreenshot, SCREENSHOT_TIMEOUT_MS } from "../../src/main/malo/screenshot";
import type { SessionInternals } from "../../src/main/malo/session-internals";

const PNG = Buffer.from("png-bytes").toString("base64");
const never = () => new Promise<never>(() => undefined);

afterEach(() => {
  vi.useRealTimers();
});

describe("截图调用带截止时间", () => {
  it("按时回来的截图返回 base64，参数原样发给 Page.captureScreenshot", async () => {
    const send = vi.fn(async () => ({ data: PNG }));

    await expect(
      captureScreenshot({ send }, { fromSurface: true, clip: { x: 1, y: 2, width: 3, height: 4, scale: 1 } }),
    ).resolves.toBe(PNG);
    expect(send).toHaveBeenCalledExactlyOnceWith("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      clip: { x: 1, y: 2, width: 3, height: 4, scale: 1 },
    });
    await expect(captureScreenshot({ send })).resolves.toBe(PNG);
    expect(send).toHaveBeenLastCalledWith("Page.captureScreenshot", { format: "png" });
  });

  it("页面正在跳转、命令不返回：到 3000ms 以 E_STEP_TIMEOUT 放弃，不留定时器", async () => {
    vi.useFakeTimers();
    const pending = captureScreenshot({ send: never });
    const settled = vi.fn();
    void pending.then(settled, settled);

    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).rejects.toMatchObject({
      code: "E_STEP_TIMEOUT",
      message: expect.stringContaining("截图 3000ms 内没有返回"),
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("CDP 自己报错时原样抛出，不混成超时", async () => {
    const failure = new DemoError("E_UNSUPPORTED", "boom");
    const send = vi.fn(async () => {
      throw failure;
    });

    await expect(captureScreenshot({ send })).rejects.toBe(failure);
  });

  it("命令回来了却没有数据：按没有截图报错", async () => {
    for (const data of [undefined, ""]) {
      await expect(captureScreenshot({ send: async () => ({ data }) })).rejects.toMatchObject({
        code: "E_UNSUPPORTED",
        message: expect.stringContaining("截图没有返回数据"),
      });
    }
  });
});

describe("observe 的截图模式", () => {
  function observeSession(send: () => Promise<unknown>, clipRect?: { x: number; y: number; width: number; height: number } | null) {
    return {
      assertOpen: vi.fn(),
      touch: vi.fn(),
      record: vi.fn(),
      navigationState: null,
      failedRequests: [],
      consoleErrors: [],
      stage: { view: { webContents: { isLoading: () => false } } },
      driver: {
        evaluate: vi.fn(async (expression: string) =>
          expression.includes("getBoundingClientRect") ? clipRect : {
            url: "http://127.0.0.1/",
            title: "T",
            ready_state: "complete",
            viewport: { width: 1280, height: 800, dpr: 1 },
            dom: { elements: 1, interactive: 0, text_length: 0 },
            body_text: "hi",
          },
        ),
        send,
      },
    } as unknown as SessionInternals;
  }

  it("截图照常返回，记一条 observe.screenshot；裁剪矩形原样传给截图命令", async () => {
    const session = observeSession(async () => ({ data: PNG }));

    const plain = await observePage(session, "screenshot");
    expect(plain.screenshot).toEqual({ mime_type: "image/png", base64: PNG });
    expect(plain).not.toHaveProperty("screenshot_clip");
    expect(session.record).toHaveBeenLastCalledWith("observe.screenshot", {
      bytes: Buffer.byteLength(PNG, "base64"),
      clip: null,
    });

    const clipped = observeSession(vi.fn(async () => ({ data: PNG })), { x: 10, y: 20, width: 30, height: 40 });
    const withClip = await observePage(clipped, "screenshot", 2_000, "#panel");
    expect(withClip.screenshot_clip).toEqual({ selector: "#panel", x: 10, y: 20, width: 30, height: 40 });
    expect(clipped.driver.send).toHaveBeenCalledExactlyOnceWith("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      clip: { x: 10, y: 20, width: 30, height: 40, scale: 1 },
    });
  });

  it("截图命令不返回：到 3000ms 以 E_STEP_TIMEOUT 报错，不记 observe.screenshot", async () => {
    vi.useFakeTimers();
    const session = observeSession(never);
    const pending = observePage(session, "screenshot");
    const settled = vi.fn();
    void pending.then(settled, settled);

    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS);
    await expect(pending).rejects.toMatchObject({ code: "E_STEP_TIMEOUT" });
    expect(session.record).not.toHaveBeenCalledWith("observe.screenshot", expect.anything());
    expect(vi.getTimerCount()).toBe(0);
  });
});
