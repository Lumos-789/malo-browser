import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrowserSession,
  type BrowserSessionOptions,
} from "../../src/main/malo/browser-session";
import { SCREENSHOT_TIMEOUT_MS } from "../../src/main/malo/screenshot";

// vi.mock 的工厂在模块求值时执行，早于测试文件顶层语句，所以假实现放在 vi.hoisted 里
const fake = vi.hoisted(() => {
  type PopupDetails = { url: string; disposition: string };
  function fakeWebContents() {
    const handlers = new Map<string, () => void>();
    const sessionHandlers = new Map<string, (...args: never[]) => void>();
    const openHandler = { current: null as null | ((details: PopupDetails) => { action: string }) };
    return {
      destroyed: false,
      id: 7,
      session: {
        permissionHandler: null as null | ((contents: unknown, permission: string, callback: (granted: boolean) => void) => void),
        setPermissionRequestHandler(handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void) {
          this.permissionHandler = handler;
        },
        on(event: string, handler: (...args: never[]) => void) {
          sessionHandlers.set(event, handler);
        },
        /** 触发 Electron session 上的监听器（如 will-download） */
        fire(event: string, ...args: unknown[]) {
          sessionHandlers.get(event)?.(...(args as never[]));
        },
        async clearStorageData() {},
        async clearCache() {},
        webRequest: { onErrorOccurred() {}, onCompleted() {} },
      },
      loadURL: vi.fn(async () => undefined),
      setWindowOpenHandler(handler: (details: PopupDetails) => { action: string }) {
        openHandler.current = handler;
      },
      /** 页面调了 window.open */
      openPopup(url: string) {
        return openHandler.current?.({ url, disposition: "new-window" }) ?? { action: "allow" };
      },
      on(event: string, handler: () => void) {
        handlers.set(event, handler);
      },
      emit(event: string) {
        handlers.get(event)?.();
      },
      isDestroyed() {
        return this.destroyed;
      },
      getURL: () => "about:blank",
      getTitle: () => "",
      isLoading: () => false,
    };
  }

  class FakeStage {
    static instances: FakeStage[] = [];
    visible = false;
    closed = false;
    readonly view = { webContents: fakeWebContents() };
    constructor(readonly options: { onWindowClosed?: () => void }) {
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
      this.closed = true;
      this.visible = false;
      this.view.webContents.destroyed = true;
      this.view.webContents.emit("destroyed");
    }
    humanClose() {
      this.visible = false;
      this.options.onWindowClosed?.();
    }
    /** 页面在会话之外被销毁（例如经 CDP 调试口关掉页面目标） */
    losePage() {
      this.view.webContents.destroyed = true;
      this.view.webContents.emit("destroyed");
    }
  }

  class FakeDriver {
    static instances: FakeDriver[] = [];
    evaluate = vi.fn(async () => null);
    attach = vi.fn(async () => undefined);
    detach = vi.fn();
    send = vi.fn(async () => ({ data: Buffer.from("png-bytes").toString("base64") }));
    onCdpEvent = vi.fn(() => () => undefined);
    lastLifecycleAt = vi.fn(() => undefined);
    constructor() {
      FakeDriver.instances.push(this);
    }
  }

  return { FakeStage, FakeDriver };
});

vi.mock("../../src/main/windows/stage-window", () => ({ StageWindow: fake.FakeStage }));
vi.mock("../../src/main/electron-page-driver", () => ({ ElectronPageDriver: fake.FakeDriver }));

type FakeStage = InstanceType<typeof fake.FakeStage>;
type FakeDriver = InstanceType<typeof fake.FakeDriver>;
const stageOf = (session: BrowserSession) =>
  fake.FakeStage.instances[fake.FakeStage.instances.length - 1] as FakeStage;
const driverOf = () => fake.FakeDriver.instances[fake.FakeDriver.instances.length - 1] as FakeDriver;

const ASSERT_STATE = {
  url: "about:blank",
  title: "",
  visible: false,
  hidden_visible: null,
  text: null,
  value: null,
  value_redacted: false,
  count: null,
  invalid_selector: null,
};

const tmpDirs: string[] = [];

async function newSession(extra: Partial<BrowserSessionOptions> = {}): Promise<BrowserSession> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "malo-browser-session-"));
  tmpDirs.push(rootDir);
  const session = await BrowserSession.create({ leaseId: "lease-test", name: "s", rootDir, ...extra });
  driverOf().evaluate.mockResolvedValue(ASSERT_STATE);
  return session;
}

afterEach(async () => {
  fake.FakeStage.instances = [];
  fake.FakeDriver.instances = [];
  vi.clearAllMocks();
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("BrowserSession 进行中保护", () => {
  it("有操作在进行、或窗口正显示给人看时不算空闲", async () => {
    const session = await newSession();
    const stage = stageOf(session);
    expect(session.isPinned()).toBe(false);

    const pending = session.assertExpectations({ visible: "#never", timeout_ms: 400 });
    await vi.waitFor(() => expect(driverOf().evaluate).toHaveBeenCalled());
    expect(session.isPinned()).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: "E_ASSERTION_FAILED" });
    expect(session.isPinned()).toBe(false);

    await session.watch({ show: true });
    expect(session.isPinned()).toBe(true);
    await session.watch({ show: false });
    expect(session.isPinned()).toBe(false);
    await session.close();
    expect(session.isPinned()).toBe(false);
    expect(stage.closed).toBe(true);
  });

  it("关闭会话时，进行中的操作立刻以 E_SESSION_NOT_FOUND 失败而不是挂住", async () => {
    const session = await newSession();
    const pending = session.assertExpectations({ visible: "#never", timeout_ms: 60_000 });
    const settled = vi.fn();
    void pending.then(settled, settled);
    await vi.waitFor(() => expect(driverOf().evaluate).toHaveBeenCalled());

    await session.close();
    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    await expect(pending).rejects.toMatchObject({
      code: "E_SESSION_NOT_FOUND",
      message: expect.stringContaining("操作进行中被关闭"),
    });
    // 关闭之后再来的操作直接 404，不碰页面
    await expect(session.navigate("https://example.com")).rejects.toMatchObject({
      code: "E_SESSION_NOT_FOUND",
    });
  });

  it("observe / snapshot / extract 也受 running() 保护：进行中不算空闲，关会话立刻 404", async () => {
    for (const run of [
      (s: BrowserSession) => s.observe("light"),
      (s: BrowserSession) => s.snapshot(),
      (s: BrowserSession) => s.extract({ selector: "#x" }),
    ]) {
      const session = await newSession();
      driverOf().evaluate.mockImplementationOnce(() => new Promise<never>(() => undefined));
      const pending = run(session);
      const settled = vi.fn();
      void pending.then(settled, settled);
      await vi.waitFor(() => expect(driverOf().evaluate).toHaveBeenCalled());
      expect(session.isPinned()).toBe(true);

      await session.close();
      await vi.waitFor(() => expect(settled).toHaveBeenCalled());
      await expect(pending).rejects.toMatchObject({
        code: "E_SESSION_NOT_FOUND",
        message: expect.stringContaining("操作进行中被关闭"),
      });
      expect(session.isPinned()).toBe(false);
    }
  });
});

describe("BrowserSession 会话摘要与等待条件", () => {
  it("摘要带档案、页面、可见性与权限，不再有人机状态字段", async () => {
    const session = await newSession({ profile: "work", permissions: ["clipboard-read"] });

    expect(session.summary()).toEqual({
      session_id: session.id,
      name: "s",
      profile: "work",
      url: "about:blank",
      title: "",
      created_at: session.createdAt,
      last_used_at: expect.any(String),
      visible: false,
      permissions: ["clipboard-read"],
    });
    // 没调过 watch：事件流里没有窗口开合，更没有人机信号
    expect(session.eventsAfter(0).events.map((event) => event.type)).toEqual(["session.created"]);
    await session.close();
  });

  it("wait_for 只给 human（已删除的条件）时按缺条件报错，不再等任何人", async () => {
    const session = await newSession();

    await expect(session.act({ type: "wait_for", human: true } as never)).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
      message: expect.stringContaining("wait_for 需要 selector 或 text"),
    });
    await session.close();
  });
});

describe("BrowserSession 窗口状态", () => {
  it("人关掉窗口后会话还在：记一条 window.closed，下次 watch 照常再弹出来", async () => {
    const session = await newSession();
    const stage = stageOf(session);

    await session.watch({ show: true });
    expect(session.summary().visible).toBe(true);

    stage.humanClose();
    expect(session.isClosed()).toBe(false);
    expect(session.summary().visible).toBe(false);
    expect(session.eventsAfter(0).events.map((event) => event.type)).toContain("window.closed");

    const shown = await session.watch({ show: true });
    expect(shown).toMatchObject({ visible: true, window: "shown" });
    expect(stageOf(session)).toBe(stage);
    await session.close();
  });

  it("隐藏窗口后 watch 如实回报不可见", async () => {
    const session = await newSession();
    expect(await session.watch({ show: true })).toMatchObject({ visible: true, window: "shown" });
    expect(await session.watch({ show: false })).toMatchObject({ visible: false, window: "hidden" });
    expect(session.summary().visible).toBe(false);
    await session.close();
  });

  it("watch 开合在事件流里留 watch.shown / watch.hidden，但没有人机信号事件", async () => {
    const session = await newSession();
    await session.watch({ show: true });
    await session.watch({ show: false });
    const types = session.eventsAfter(0).events.map((event) => event.type);
    expect(types).toContain("watch.shown");
    expect(types).toContain("watch.hidden");
    expect(types.some((type) => type.startsWith("human."))).toBe(false);
    await session.close();
  });
});

describe("BrowserSession 抢前台开关", () => {
  it("默认拒绝 focus=true：窗口只以不抢焦点的方式出现；login 的 watch 模式与显示参数已删", async () => {
    const session = await newSession();
    const stage = stageOf(session);

    await expect(session.watch({ show: true, focus: true })).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining("--allow-focus"),
    });
    expect(stage.visible).toBe(false);
    await expect(session.login({ mode: "watch", focus: true } as never)).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining("watch"),
    });
    await expect(
      session.login({ mode: "password", username: "demo", password: "x", focus: true } as never),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining("watch 工具"),
    });
    // 不带 focus 的请求照常
    expect(await session.watch({ show: true })).toMatchObject({ focused: false });
    await session.close();
  });

  it("daemon 以 --allow-focus 启动时才接受 focus=true", async () => {
    const session = await newSession({ allowFocus: true });
    const showForHuman = vi.spyOn(stageOf(session), "showForHuman");

    expect(await session.watch({ show: true, focus: true })).toMatchObject({ focused: true });
    expect(showForHuman).toHaveBeenLastCalledWith("focused");
    expect(await session.watch({ show: true })).toMatchObject({ focused: false });
    expect(showForHuman).toHaveBeenLastCalledWith("inactive");
    await session.close();
  });
});

describe("BrowserSession 页面被外部销毁", () => {
  it("记一条 page.destroyed、通知管理方，之后的摘要不再抛错，会话仍能正常关掉", async () => {
    const onPageLost = vi.fn();
    const session = await newSession({ onPageLost });
    const stage = stageOf(session);

    stage.losePage();

    expect(session.isPageLost()).toBe(true);
    expect(onPageLost).toHaveBeenCalledExactlyOnceWith(session);
    expect(session.eventsAfter(0).events.map((event) => event.type)).toContain("page.destroyed");
    expect(session.summary()).toMatchObject({ session_id: session.id, url: "", title: "" });
    await expect(session.close()).resolves.toBeUndefined();
    expect(stage.closed).toBe(true);
  });

  it("自己关会话时页面随之销毁，不算页面丢失", async () => {
    const onPageLost = vi.fn();
    const session = await newSession({ onPageLost });

    await session.close();

    expect(onPageLost).not.toHaveBeenCalled();
    expect(session.isPageLost()).toBe(false);
  });
});

describe("BrowserSession 弹窗", () => {
  it("默认拦下 window.open，记下目标地址；动作期间触发的弹窗随动作结果带回", async () => {
    const session = await newSession();
    const stage = stageOf(session);
    const page = stage.view.webContents;

    expect(page.openPopup("https://example.com/pop?x=1")).toEqual({ action: "deny" });
    expect(session.lastPopup).toEqual({ seq: 1, url: "https://example.com/pop?x=1", adopted: false });
    expect(session.eventsAfter(0).events.at(-1)).toMatchObject({
      type: "navigation.popup_blocked",
      detail: { url: "https://example.com/pop?x=1", disposition: "new-window" },
    });
    // 创建会话时只加载过 about:blank，弹窗地址没有被打开
    expect(page.loadURL).toHaveBeenCalledExactlyOnceWith("about:blank");

    // 动作执行期间页面弹窗：结果里带上 popup
    const popupBefore = session.popupSeq;
    driverOf().evaluate.mockImplementationOnce(async () => {
      page.openPopup("https://example.com/pop?x=2");
      return ASSERT_STATE;
    });
    const result = await session.act({ type: "sleep", ms: 0 });
    expect(result.popup).toEqual({ seq: popupBefore + 1, url: "https://example.com/pop?x=2", adopted: false });
    // 没有弹窗的动作不带这个字段
    driverOf().evaluate.mockResolvedValue(ASSERT_STATE);
    expect(await session.act({ type: "sleep", ms: 0 })).not.toHaveProperty("popup");
    // observe: false 时跳过动作后页面求值，observation 返回 null
    driverOf().evaluate.mockClear();
    const silent = await session.act({ type: "sleep", ms: 0, observe: false });
    expect(silent.observation).toBeNull();
    expect(driverOf().evaluate).not.toHaveBeenCalled();
    await expect(session.act({ type: "sleep", ms: 0, observe: "no" as unknown as boolean })).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
    });
    await session.close();
  });

  it("adopt 模式：把弹窗地址在当前页面打开并标记 adopted；非 http(s) 的仍然只拦不开", async () => {
    const session = await newSession({ popup: "adopt" });
    const page = stageOf(session).view.webContents;

    expect(page.openPopup("https://example.com/next")).toEqual({ action: "deny" });
    expect(session.lastPopup).toEqual({ seq: 1, url: "https://example.com/next", adopted: true });
    expect(page.loadURL).toHaveBeenCalledWith("https://example.com/next");
    expect(session.eventsAfter(0).events.at(-1)?.type).toBe("navigation.popup_adopted");

    expect(page.openPopup("about:blank#blocked")).toEqual({ action: "deny" });
    expect(session.lastPopup).toEqual({ seq: 2, url: "about:blank#blocked", adopted: false });
    expect(page.loadURL.mock.calls.map(([url]) => url)).toEqual(["about:blank", "https://example.com/next"]);
    await session.close();
  });
});

describe("BrowserSession 事件留档", () => {
  it("分页返回事件并带游标与断档数；事件同时落到 events.jsonl，关闭后文件完整", async () => {
    const session = await newSession({ eventLimit: 4 });
    expect(session.eventsLog.endsWith("events.jsonl")).toBe(true);
    session.record("a");
    session.record("b");
    session.record("c");

    const page = session.eventsAfter(0, 100);
    // session.created + a/b/c 共 4 条，恰好占满缓冲
    expect(page.events.map((event) => event.type)).toEqual(["session.created", "a", "b", "c"]);
    expect(page.next_after).toBe(4);
    expect(page.dropped).toBe(0);
    expect(session.eventsAfter(0, 2)).toMatchObject({ next_after: 2, dropped: 0 });
    session.record("d");
    expect(session.eventsAfter(0, 100)).toMatchObject({ dropped: 1, next_after: 5 });

    await session.close();
    const written = (await readFile(session.eventsLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(written.map((event: { type: string }) => event.type)).toEqual([
      "session.created",
      "a",
      "b",
      "c",
      "d",
      "session.closed",
    ]);
  });
});

describe("BrowserSession 页面权限", () => {
  it("页面权限默认全拒；点名放开的才放行，并留下 granted / denied 事件", async () => {
    const ask = (session: BrowserSession, permission: string) => {
      const partition = stageOf(session).view.webContents.session;
      const answers: boolean[] = [];
      partition.permissionHandler?.({ id: 7 }, permission, (granted) => answers.push(granted));
      partition.permissionHandler?.({ id: 99 }, permission, (granted) => answers.push(granted));
      return answers;
    };
    const plain = await newSession();
    expect(ask(plain, "clipboard-read")).toEqual([false, false]);
    expect(plain.eventsAfter(0).events.at(-1)?.type).toBe("permission.denied");

    const allowed = await newSession({ permissions: ["clipboard-read", "clipboard-read"] });
    expect(allowed.summary().permissions).toEqual(["clipboard-read"]);
    expect(ask(allowed, "clipboard-read")).toEqual([true, false]);
    expect(ask(allowed, "geolocation")).toEqual([false, false]);
    expect(allowed.eventsAfter(0).events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["permission.granted", "permission.denied"]),
    );
    await plain.close();
    await allowed.close();
  });

  it("拒绝创建带不可放开权限的会话", async () => {
    await expect(BrowserSession.create({ leaseId: "l", rootDir: os.tmpdir(), permissions: ["fileSystem"] as never[] })).rejects.toThrow(/不可放开的页面权限/);
  });
});

describe("BrowserSession 下载落盘", () => {
  /** 页面发起一次下载：返回 daemon 给它定的保存路径 */
  function startDownload(session: BrowserSession, filename: string): string {
    const item = { getFilename: () => filename, setSavePath: vi.fn(), once: vi.fn() };
    stageOf(session).view.webContents.session.fire("will-download", { preventDefault: vi.fn() }, item, { id: 7 });
    return item.setSavePath.mock.calls[0]?.[0] as string;
  }

  const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  it("中文等非 ASCII 文件名原样保留，只加时间戳前缀", async () => {
    const session = await newSession();
    for (const name of ["年度报告.pdf", "报告 (最终版).pdf", "季度 总结.xlsx", "合同·2026.pdf", "report (final) v2.pdf"]) {
      const target = startDownload(session, name);
      expect(path.dirname(target)).toBe(session.downloadsDir);
      expect(path.basename(target)).toMatch(new RegExp(`^\\d+-${escapeRegExp(name)}$`));
      expect(session.eventsAfter(0).events.at(-1)).toMatchObject({ type: "download.started", detail: { target } });
    }
    await session.close();
  });

  it("文件系统不允许的字符换成下划线：反斜杠、控制字符与 Windows 的保留字符", async () => {
    const session = await newSession();
    const landed = (filename: string) => path.basename(startDownload(session, filename)).replace(/^\d+-/, "");
    expect(landed("a\\b:c?")).toBe("a_b_c_");
    expect(landed("报告\u0000\u001f.txt")).toBe("报告_.txt");
    expect(landed('a<b>c|d*e"f.txt')).toBe("a_b_c_d_e_f.txt");
    expect(landed("dir/年度报告.pdf")).toBe("年度报告.pdf");
    expect(landed("   ")).toBe("download");
    expect(landed("..")).toBe("download");
    await session.close();
  });
});

describe("BrowserSession 失败截图", () => {
  it("按时拿到的截图落在 artifacts（0600），返回路径", async () => {
    const session = await newSession();
    driverOf().send.mockResolvedValue({ data: Buffer.from("png-bytes").toString("base64") });

    const target = await session.captureFailure();

    expect(target).toMatch(/^.*\/failure-\d+\.png$/);
    expect(await readFile(target!, "utf8")).toBe("png-bytes");
    expect((await stat(target!)).mode & 0o777).toBe(0o600);
    expect(driverOf().send).toHaveBeenCalledExactlyOnceWith("Page.captureScreenshot", { format: "png" });
    await session.close();
  });

  it("截图的 CDP 调用不返回：3000ms 后按没有截图返回 null、原因进 stderr；之后命令回来了也不落文件", async () => {
    vi.useFakeTimers();
    const session = await newSession();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let deliver: ((value: { data: string }) => void) | undefined;
    driverOf().send.mockImplementation(() => new Promise((resolve) => {
      deliver = resolve;
    }));
    const pending = session.captureFailure();
    const settled = vi.fn();
    void pending.then(settled, settled);

    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeNull();
    expect(errorLog).toHaveBeenCalledOnce();
    expect(errorLog.mock.calls[0]?.[0]).toContain("截图 3000ms 内没有返回");

    deliver?.({ data: Buffer.from("too late").toString("base64") });
    await Promise.resolve();
    expect((await readdir(session.artifactsDir)).filter((name) => name.startsWith("failure-"))).toEqual([]);

    // 同一个会话之后的截图照常可用
    driverOf().send.mockResolvedValue({ data: Buffer.from("next").toString("base64") });
    await expect(session.captureFailure()).resolves.toMatch(/failure-\d+\.png$/);
    vi.useRealTimers();
    await session.close();
  });

  it("动作瞬间失败、截图挂住：请求带着原来的错误在截止时间内返回，screenshotPath 为空，会话不再被占住", async () => {
    vi.useFakeTimers();
    const session = await newSession();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    driverOf().send.mockImplementation(() => new Promise<never>(() => undefined));

    const pending = session.act({ type: "wait_for", selector: "#x", timeout_ms: 120_001 });
    const settled = vi.fn();
    void pending.then(settled, settled);
    await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    expect(session.isPinned()).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
      message: expect.stringContaining("wait_for.timeout_ms 必须是 0-120000 的毫秒数"),
      screenshotPath: undefined,
    });
    expect(session.isPinned()).toBe(false);
    expect(session.eventsAfter(0).events.at(-1)).toMatchObject({
      type: "action.failed",
      detail: { action: "wait_for", screenshotPath: null },
    });
    expect((await readdir(session.artifactsDir)).filter((name) => name.startsWith("failure-"))).toEqual([]);
    vi.useRealTimers();
    await session.close();
  });
});
