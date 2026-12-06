import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserToolbar, formatWindowTitle } from "../../src/main/windows/browser-toolbar";
import type { BrowserToolbarState } from "../../src/shared/toolbar";

type MenuItem = { label?: string; role?: string; type?: string; enabled?: boolean; click?: () => void };

const fake = vi.hoisted(() => {
  const popups: Array<{ window: unknown; template: MenuItem[] }> = [];
  return {
    popups,
    buildFromTemplate: vi.fn((template: MenuItem[]) => ({
      popup: (options: { window: unknown }) => {
        fake.popups.push({ window: options.window, template });
      },
    })),
  };
});

vi.mock("electron", () => ({ Menu: { buildFromTemplate: fake.buildFromTemplate } }));

class FakePage extends EventEmitter {
  url = "";
  title = "";
  destroyed = false;
  canGoBack = false;
  canGoForward = false;
  backs = 0;
  forwards = 0;
  reloads = 0;
  readonly navigationHistory = {
    canGoBack: () => this.canGoBack,
    canGoForward: () => this.canGoForward,
    goBack: () => {
      this.backs += 1;
    },
    goForward: () => {
      this.forwards += 1;
    },
  };

  getURL() {
    return this.url;
  }
  getTitle() {
    return this.title;
  }
  reload() {
    this.reloads += 1;
  }
  isDestroyed() {
    return this.destroyed;
  }
}

class FakeWindow {
  titles: string[] = [];
  destroyed = false;
  setTitle(title: string) {
    this.titles.push(title);
  }
  isDestroyed() {
    return this.destroyed;
  }
}

const pageState = (patch: Partial<BrowserToolbarState> = {}): BrowserToolbarState => ({
  url: "",
  title: "",
  canGoBack: false,
  canGoForward: false,
  ...patch,
});

afterEach(() => {
  fake.popups.length = 0;
  vi.clearAllMocks();
});

describe("formatWindowTitle", () => {
  it("shows the page title and its http(s) address", () => {
    expect(formatWindowTitle(pageState({ title: "回测对话", url: "https://yoda.test/chat" }))).toBe(
      "回测对话 — https://yoda.test/chat",
    );
    expect(formatWindowTitle(pageState({ url: "http://127.0.0.1:8080/x" }))).toBe("http://127.0.0.1:8080/x");
  });

  it("shows the address alone while the page has no title of its own", () => {
    // 加载中 Chromium 先拿地址当临时标题：不能闪一下「地址 — 地址」
    expect(formatWindowTitle(pageState({ title: "127.0.0.1:8080/x", url: "http://127.0.0.1:8080/x" }))).toBe(
      "http://127.0.0.1:8080/x",
    );
    expect(formatWindowTitle(pageState({ title: "example.com", url: "https://example.com/" }))).toBe(
      "https://example.com/",
    );
    expect(formatWindowTitle(pageState({ title: "  ", url: "https://a.test/p" }))).toBe("https://a.test/p");
  });

  it("hides addresses a person cannot read and falls back when there is nothing to show", () => {
    expect(formatWindowTitle(pageState({ title: "one", url: "data:text/html,<h1>one</h1>" }))).toBe("one");
    expect(formatWindowTitle(pageState({ url: "about:blank" }), "malo-browser - s1")).toBe("malo-browser - s1");
    expect(formatWindowTitle(pageState({ title: "  ", url: "  " }), "fallback")).toBe("fallback");
  });
});

describe("BrowserToolbar", () => {
  const setup = (options: { withWindow?: boolean } = {}) => {
    const page = new FakePage();
    const window = new FakeWindow();
    const toolbar = new BrowserToolbar(
      { webContents: page } as unknown as ConstructorParameters<typeof BrowserToolbar>[0],
      {
        window: options.withWindow === false ? undefined : window,
        fallbackTitle: "malo-browser - s1",
      },
    );
    return { page, window, toolbar };
  };
  const item = (toolbar: BrowserToolbar, label: string): MenuItem =>
    toolbar.buildMenuTemplate().find((entry) => entry.label === label) as MenuItem;
  const labels = (toolbar: BrowserToolbar) =>
    toolbar.buildMenuTemplate().map((entry) => entry.role ?? entry.label ?? entry.type);

  it("mirrors the page into the window title as it navigates", () => {
    const { page, window, toolbar } = setup();
    expect(window.titles).toEqual(["malo-browser - s1"]);

    page.url = "http://127.0.0.1:8080/x";
    page.title = "127.0.0.1:8080/x";
    page.emit("did-navigate");
    page.title = "A";
    page.emit("page-title-updated");
    page.url = "https://a.test/#top";
    page.emit("did-navigate-in-page");
    page.title = "A2";
    page.emit("page-title-updated");

    expect(window.titles.slice(1)).toEqual([
      "http://127.0.0.1:8080/x",
      "A — http://127.0.0.1:8080/x",
      "A — https://a.test/#top",
      "A2 — https://a.test/#top",
    ]);
    expect(labels(toolbar)).toContain("重新加载");
  });

  it("follows the page view to a new window and stops touching windows once destroyed", () => {
    const { page, window, toolbar } = setup();
    const next = new FakeWindow();
    page.url = "https://a.test/";
    page.emit("did-navigate");
    window.titles.length = 0;

    toolbar.attachWindow(next);
    expect(next.titles).toEqual(["https://a.test/"]);
    page.emit("page-title-updated");
    expect(next.titles).toHaveLength(2);
    expect(window.titles).toEqual([]);

    toolbar.destroy();
    toolbar.attachWindow(next);
    page.emit("did-navigate");
    expect(next.titles).toHaveLength(2);
  });

  it("waits for a window without failing when it is created before the window exists", () => {
    const { page, toolbar } = setup({ withWindow: false });
    expect(() => page.emit("did-navigate")).not.toThrow();
    const window = new FakeWindow();
    toolbar.attachWindow(window);
    expect(window.titles).toEqual(["malo-browser - s1"]);
  });

  it("menu has only navigation and system editing — the human-signal items are gone", () => {
    const { toolbar } = setup();
    expect(labels(toolbar)).toEqual([
      "后退",
      "前进",
      "重新加载",
      "separator",
      "cut",
      "copy",
      "paste",
      "selectAll",
    ]);
    for (const label of ["完成", "已完成", "暂停", "继续", "停止"]) {
      expect(toolbar.buildMenuTemplate().some((entry) => entry.label === label)).toBe(false);
    }
  });

  it("lets navigation follow the page history and edit the page only while it lives", () => {
    const { page, toolbar } = setup();
    item(toolbar, "后退").click?.();
    item(toolbar, "前进").click?.();
    expect([page.backs, page.forwards]).toEqual([0, 0]);
    expect([item(toolbar, "后退").enabled, item(toolbar, "前进").enabled]).toEqual([false, false]);

    page.canGoBack = true;
    page.canGoForward = true;
    expect([item(toolbar, "后退").enabled, item(toolbar, "前进").enabled]).toEqual([true, true]);
    item(toolbar, "后退").click?.();
    item(toolbar, "前进").click?.();
    item(toolbar, "重新加载").click?.();
    expect([page.backs, page.forwards, page.reloads]).toEqual([1, 1, 1]);

    toolbar.destroy();
    page.canGoBack = true;
    toolbar.back();
    toolbar.forward();
    toolbar.reload();
    expect([page.backs, page.forwards, page.reloads]).toEqual([1, 1, 1]);
  });

  it("answers a right-click with the menu for this window and stops after destroy", () => {
    const { page, window, toolbar } = setup();
    const preventDefault = vi.fn();
    page.emit("context-menu", { preventDefault });

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(fake.popups).toHaveLength(1);
    expect(fake.popups[0].window).toBe(window);
    expect(fake.popups[0].template.some((entry) => entry.label === "完成")).toBe(false);

    toolbar.destroy();
    page.emit("context-menu", { preventDefault: vi.fn() });
    expect(fake.popups).toHaveLength(1);
  });

  it("does not pop a menu for a window that is already gone", () => {
    const { page, window, toolbar } = setup();
    window.destroyed = true;
    page.emit("context-menu", { preventDefault: vi.fn() });
    expect(fake.popups).toHaveLength(0);
  });

  it("reads a destroyed page as blank instead of throwing", () => {
    const { page, toolbar } = setup();
    page.destroyed = true;
    expect(toolbar.state()).toEqual(pageState());
    expect(labels(toolbar)).toContain("重新加载");
  });
});
