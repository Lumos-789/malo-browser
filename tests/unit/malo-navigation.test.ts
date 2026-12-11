import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DemoError } from "../../src/shared/errors";
import { BrowserSession } from "../../src/main/malo/browser-session";
import { navigatePage, settleNavigation, validateUrl } from "../../src/main/malo/navigation";
import type { SessionInternals } from "../../src/main/malo/session-internals";

const refused = (raw: string): DemoError | null => {
  try {
    validateUrl(raw);
    return null;
  } catch (error) {
    return error as DemoError;
  }
};

describe("validateUrl：导航只放行不带凭据的 http/https", () => {
  it("放行 http 与 https，返回规范化后的地址", () => {
    expect(validateUrl("https://example.com/path?q=1#top")).toBe("https://example.com/path?q=1#top");
    expect(validateUrl("http://127.0.0.1:4788/index.html")).toBe("http://127.0.0.1:4788/index.html");
    expect(validateUrl("HTTPS://EXAMPLE.COM")).toBe("https://example.com/");
  });

  it.each([
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "about:blank",
    "blob:https://example.com/7b1f",
    "chrome://settings",
    "ftp://example.com/pub",
    "ws://example.com/socket",
  ])("拒绝 %s：只允许 http/https", (raw) => {
    expect(refused(raw)).toMatchObject({
      code: "E_NAV_BLOCKED",
      message: expect.stringContaining("只允许 http/https 导航"),
    });
  });

  it.each([
    "https://user:pass@example.com/",
    "http://user@example.com/",
    "https://example.com:8080@sub.example.com/",
  ])("拒绝 %s：URL 里不许带 credentials", (raw) => {
    expect(refused(raw)).toMatchObject({
      code: "E_NAV_BLOCKED",
      message: expect.stringContaining("URL 不允许包含 credentials"),
    });
  });

  it("@ 出现在路径、查询串或片段里不算凭据", () => {
    for (const raw of [
      "https://example.com/@user/status/1",
      "https://example.com/reset?token=a:b@c",
      "https://example.com/#@mention",
    ]) {
      expect(refused(raw), raw).toBeNull();
    }
  });

  it.each(["", "example.com", "not a url", "http://"])("拒绝 %p：解析不了的地址", (raw) => {
    expect(refused(raw)).toMatchObject({ code: "E_NAV_BLOCKED", message: expect.stringContaining("无效 URL") });
  });
});

describe("navigate 工具的导航闸门", () => {
  it("地址不合规时在碰页面之前就拒绝，不留导航事件", async () => {
    const session = {
      assertOpen: vi.fn(),
      touch: vi.fn(),
      record: vi.fn(),
      failedRequests: [],
      consoleErrors: [],
      driver: { navigate: vi.fn(async () => undefined) },
    } as unknown as SessionInternals;

    await expect(navigatePage(session, "file:///etc/passwd", 30_000, 6_000)).rejects.toMatchObject({
      code: "E_NAV_BLOCKED",
      message: expect.stringContaining("只允许 http/https 导航"),
    });
    await expect(navigatePage(session, "https://user:pass@example.com/", 30_000, 6_000)).rejects.toMatchObject({
      code: "E_NAV_BLOCKED",
      message: expect.stringContaining("URL 不允许包含 credentials"),
    });
    expect(session.driver.navigate).not.toHaveBeenCalled();
    expect(session.touch).not.toHaveBeenCalled();
    expect(session.record).not.toHaveBeenCalled();
  });
});

// vi.mock 的工厂在模块求值时执行，早于测试文件顶层语句，所以假实现放在 vi.hoisted 里
const fake = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  function fakeWebContents() {
    const handlers = new Map<string, Handler>();
    return {
      destroyed: false,
      id: 7,
      session: {
        setPermissionRequestHandler() {},
        on() {},
        async clearStorageData() {},
        async clearCache() {},
        webRequest: { onErrorOccurred() {}, onCompleted() {} },
      },
      loadURL: vi.fn(async () => undefined),
      setWindowOpenHandler() {},
      on(event: string, handler: Handler) {
        handlers.set(event, handler);
      },
      /** 页面自己发起导航（will-navigate）或被重定向（will-redirect）时 Electron 触发的事件 */
      fire(event: string, ...args: unknown[]) {
        handlers.get(event)?.(...args);
      },
      isDestroyed() {
        return this.destroyed;
      },
      getURL: () => "about:blank",
      getTitle: () => "",
    };
  }

  class FakeStage {
    static instances: FakeStage[] = [];
    visible = false;
    readonly view = { webContents: fakeWebContents() };
    constructor() {
      FakeStage.instances.push(this);
    }
    showForHuman() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
    }
    resize() {}
    isVisible() {
      return this.visible;
    }
    close() {
      this.visible = false;
      this.view.webContents.destroyed = true;
    }
  }

  class FakeDriver {
    attach = vi.fn(async () => undefined);
    detach = vi.fn();
    send = vi.fn(async () => ({}));
    onCdpEvent = vi.fn(() => () => undefined);
  }

  return { FakeStage, FakeDriver };
});

vi.mock("../../src/main/windows/stage-window", () => ({ StageWindow: fake.FakeStage }));
vi.mock("../../src/main/electron-page-driver", () => ({ ElectronPageDriver: fake.FakeDriver }));

const pageOf = (session: BrowserSession) => fake.FakeStage.instances.at(-1)!.view.webContents;
const navigationEvent = () => ({ preventDefault: vi.fn() });
const REFUSED_TARGETS = [
  "file:///etc/passwd",
  "javascript:alert(1)",
  "data:text/html,<h1>x</h1>",
  "https://user:pass@example.com/",
];

describe("会话的导航闸门：页面自己发起的导航与服务端重定向", () => {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    fake.FakeStage.instances = [];
    vi.clearAllMocks();
    await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function newSession(): Promise<BrowserSession> {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "malo-navigation-"));
    tmpDirs.push(rootDir);
    return BrowserSession.create({ leaseId: "lease-test", name: "s", rootDir });
  }

  it("拦下页面跳向非 http(s) 或带凭据的地址，并记下 navigation.blocked", async () => {
    const session = await newSession();
    const page = pageOf(session);

    for (const target of REFUSED_TARGETS) {
      const event = navigationEvent();
      page.fire("will-navigate", event, target);
      expect(event.preventDefault, target).toHaveBeenCalledOnce();
    }
    const allowed = navigationEvent();
    page.fire("will-navigate", allowed, "https://example.com/next");
    expect(allowed.preventDefault).not.toHaveBeenCalled();

    const blocked = session.eventsAfter(0).events.filter((event) => event.type === "navigation.blocked");
    expect(blocked.map((event) => event.detail?.target)).toEqual(REFUSED_TARGETS);
    expect(blocked[0].detail?.reason).toContain("只允许 http/https 导航");
    expect(blocked[3].detail?.reason).toContain("URL 不允许包含 credentials");
    // 放行的地址与重定向都不在这里留记录
    expect(session.eventsAfter(0).events.some((event) => event.type === "navigation.redirect_blocked")).toBe(false);
    await session.close();
  });

  it("拦下指向非 http(s) 或带凭据地址的服务端重定向，并记下 navigation.redirect_blocked", async () => {
    const session = await newSession();
    const page = pageOf(session);

    for (const target of REFUSED_TARGETS) {
      const event = navigationEvent();
      page.fire("will-redirect", event, target);
      expect(event.preventDefault, target).toHaveBeenCalledOnce();
    }
    const allowed = navigationEvent();
    page.fire("will-redirect", allowed, "https://example.com/next");
    expect(allowed.preventDefault).not.toHaveBeenCalled();

    const blocked = session.eventsAfter(0).events.filter((event) => event.type === "navigation.redirect_blocked");
    expect(blocked.map((event) => event.detail?.target)).toEqual(REFUSED_TARGETS);
    expect(blocked[0].detail?.reason).toContain("只允许 http/https 导航");
    expect(blocked[3].detail?.reason).toContain("URL 不允许包含 credentials");
    expect(session.eventsAfter(0).events.some((event) => event.type === "navigation.blocked")).toBe(false);
    await session.close();
  });
});

describe("settleNavigation：消除 networkAlmostIdle 双重静默等待", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("静态页在 networkAlmostIdle 500ms 到达后约 600ms 返回，不叠加到 1100ms+", async () => {
    vi.useFakeTimers();
    const started = Date.now();
    let idleAt: number | undefined;
    const session = {
      assertOpen: vi.fn(),
      driver: {
        evaluate: vi.fn(async () => ({ url: "https://example.com/", ready: "complete", elements: 42 })),
        lastLifecycleAt: vi.fn(() => idleAt),
      },
    } as unknown as SessionInternals;

    const pending = settleNavigation(session, 6_000);
    await vi.advanceTimersByTimeAsync(500);
    idleAt = Date.now();
    await vi.advanceTimersByTimeAsync(200);
    const result = await pending;

    expect(result.waited_ms).toBeGreaterThanOrEqual(600);
    expect(result.waited_ms).toBeLessThanOrEqual(750);
    expect(Date.now() - started).toBeLessThan(800);
  });

  it("加载后 300ms / 500ms 继续改 DOM 的页面，仍在最后一次 DOM 变化之后至少等满 600ms", async () => {
    for (const mutateAt of [300, 500]) {
      vi.useFakeTimers();
      const started = Date.now();
      let elements = 20;
      const session = {
        assertOpen: vi.fn(),
        driver: {
          evaluate: vi.fn(async () => ({ url: "https://example.com/", ready: "complete", elements })),
          lastLifecycleAt: vi.fn(() => started + 100),
        },
      } as unknown as SessionInternals;

      const pending = settleNavigation(session, 6_000);
      await vi.advanceTimersByTimeAsync(mutateAt);
      elements = 80;
      await vi.advanceTimersByTimeAsync(1_200);
      const result = await pending;

      expect(result.waited_ms).toBeGreaterThanOrEqual(mutateAt + 600);
      expect(result.dom_elements).toBe(80);
      vi.useRealTimers();
    }
  });

  it("settle_ms: 0 立即返回且不采样页面", async () => {
    vi.useFakeTimers();
    const evaluate = vi.fn();
    const session = {
      assertOpen: vi.fn(),
      driver: { evaluate, lastLifecycleAt: vi.fn(() => undefined) },
    } as unknown as SessionInternals;

    const result = await settleNavigation(session, 0);
    expect(result.waited_ms).toBe(0);
    expect(evaluate).not.toHaveBeenCalled();
  });
});
