import { afterEach, describe, expect, it, vi } from "vitest";
import { StageWindow, cascadePosition } from "../../src/main/windows/stage-window";

type Bounds = { x: number; y: number; width: number; height: number };
type FakeToolbar = { page: unknown; windows: unknown[]; destroyed: boolean };

// vi.mock 的工厂在模块求值时执行，早于测试文件顶层语句，所以假实现放在 vi.hoisted 里
const fake = vi.hoisted(() => {
  class FakeWindow {
    static instances: FakeWindow[] = [];
    readonly contentView = {
      children: [] as unknown[],
      addChildView(view: unknown) {
        this.children.push(view);
      },
    };
    readonly handlers = new Map<string, () => void>();
    readonly positions: Array<[number, number]> = [];
    content: { width: number; height: number };
    position = { x: 200, y: 150 };
    shown = 0;
    shownInactive = 0;
    hidden = 0;
    destroyed = false;

    // 关掉的窗口不再出现在 Electron 的窗口列表里
    static getAllWindows() {
      return FakeWindow.instances.filter((window) => !window.destroyed);
    }

    constructor(options: { width: number; height: number }) {
      this.content = { width: options.width, height: options.height };
      FakeWindow.instances.push(this);
    }

    on(event: string, handler: () => void) {
      this.handlers.set(event, handler);
    }

    getBounds(): Bounds {
      return { ...this.position, ...this.content };
    }

    getContentBounds() {
      return { ...this.content };
    }

    setPosition(x: number, y: number) {
      this.position = { x, y };
      this.positions.push([x, y]);
    }

    setContentSize(width: number, height: number) {
      this.content = { width, height };
      this.handlers.get("resize")?.();
    }

    show() {
      this.shown += 1;
    }

    showInactive() {
      this.shownInactive += 1;
    }

    hide() {
      this.hidden += 1;
    }

    isVisible() {
      return this.shown + this.shownInactive > this.hidden;
    }

    isDestroyed() {
      return this.destroyed;
    }

    setOpacity() {}

    setFullScreen() {}

    destroy() {
      this.destroyed = true;
      this.handlers.get("closed")?.();
    }

    close() {
      this.destroy();
    }
  }

  class FakeView {
    static instances: FakeView[] = [];
    bounds: Bounds | null = null;
    readonly webContents: FakePage = new FakePage();

    constructor() {
      FakeView.instances.push(this);
    }

    setBounds(bounds: Bounds) {
      this.bounds = bounds;
    }
  }

  class FakePage {
    destroyed = false;

    isDestroyed() {
      return this.destroyed;
    }

    close() {
      this.destroyed = true;
    }
  }

  const toolbars: FakeToolbar[] = [];  const workArea = { x: 0, y: 25, width: 1512, height: 900 };
  // 主屏之外接着的屏；默认只有主屏
  const displays: Array<{ id: number; workArea: Bounds }> = [];
  return { FakeWindow, FakeView, FakePage, toolbars, workArea, displays };
});

vi.mock("electron", () => ({
  BaseWindow: fake.FakeWindow,
  WebContentsView: fake.FakeView,
  screen: {
    getPrimaryDisplay: () => ({ id: 1, workArea: fake.workArea }),
    getAllDisplays: () => fake.displays,
  },
}));

vi.mock("../../src/main/windows/browser-toolbar", () => ({
  BrowserToolbar: class {
    readonly windows: unknown[];
    destroyed = false;
    constructor(readonly page: unknown, options: { window?: unknown } = {}) {
      this.windows = options.window ? [options.window] : [];
      fake.toolbars.push(this);
    }
    attachWindow(window: unknown) {
      this.windows.push(window);
    }
    destroy() {
      this.destroyed = true;
    }
  },
}));

vi.mock("../../src/main/windows/dock-presence", () => ({
  dockPresenceShown: vi.fn(),
  dockPresenceHidden: vi.fn(),
}));

type FakeWindow = InstanceType<typeof fake.FakeWindow>;
type FakeView = InstanceType<typeof fake.FakeView>;
type FakePage = InstanceType<typeof fake.FakePage>;
const windowOf = (stage: StageWindow) => stage.window as unknown as FakeWindow;
const viewOf = (view: unknown) => view as unknown as FakeView;
const toolbarOf = (stage: StageWindow) => stage.toolbar as unknown as FakeToolbar;

const hiddenStage = (onWindowClosed?: () => void) =>
  new StageWindow({
    width: 900,
    height: 600,
    showMode: "hidden",
    toolbar: true,
    partition: "persist:test",
    onWindowClosed,
  });

// 工具条是原生标题栏 + 右键菜单：页面视口占满窗口内容区
const PAGE_AT = { x: 0, y: 0, width: 900, height: 600 };

afterEach(() => {
  fake.FakeWindow.instances = [];
  fake.FakeView.instances = [];
  fake.toolbars.length = 0;
  fake.displays.length = 0;
  vi.clearAllMocks();
});

describe("StageWindow window lifecycle", () => {
  it("keeps a hidden session toolbar-free until it is first shown to a human", () => {
    const stage = hiddenStage();
    const window = windowOf(stage);

    expect(stage.toolbar).toBeNull();
    expect(window.contentView.children).toEqual([stage.view]);
    expect(viewOf(stage.view).bounds).toEqual(PAGE_AT);

    stage.showForHuman("inactive");
    // 工具条不往窗口里加视图：整个舞台自始至终只有页面这一个 WebContentsView（零额外渲染进程）
    expect(fake.FakeView.instances).toHaveLength(1);
    expect(window.contentView.children).toEqual([stage.view]);
    expect(window.getContentBounds()).toEqual({ width: 900, height: 600 });
    expect(viewOf(stage.view).bounds).toEqual(PAGE_AT);
    expect(toolbarOf(stage).windows).toEqual([window]);
    expect(window.shownInactive).toBe(1);
    expect(window.shown).toBe(0);
  });

  it("centres a window once and leaves it where the human put it afterwards", () => {
    const stage = hiddenStage();
    const window = windowOf(stage);

    stage.showForHuman("inactive");
    expect(window.positions).toEqual([[306, 175]]);
    window.setPosition(50, 60);

    stage.showForHuman("inactive");
    stage.hide();
    stage.showForHuman("inactive");

    expect(window.positions).toEqual([
      [306, 175],
      [50, 60],
    ]);
  });

  it("re-hosts the same page view in a fresh hidden window after the human closes it", () => {
    const onWindowClosed = vi.fn();
    const stage = hiddenStage(onWindowClosed);
    const first = windowOf(stage);
    stage.showForHuman("inactive");
    const toolbar = toolbarOf(stage);
    const page = stage.view;

    first.close();

    expect(onWindowClosed).toHaveBeenCalledOnce();
    const second = windowOf(stage);
    expect(second).not.toBe(first);
    expect(second.isDestroyed()).toBe(false);
    expect(stage.isVisible()).toBe(false);
    // 同一个页面视图被挂到新窗口上，页面视口原样保留；工具条跟着换到新窗口
    expect(stage.view).toBe(page);
    expect(second.contentView.children).toEqual([page]);
    expect(viewOf(page).bounds).toEqual(PAGE_AT);
    expect(toolbar.windows).toEqual([first, second]);

    stage.showForHuman("inactive");
    expect(second.positions).toEqual([[306, 175]]);
    expect(second.shownInactive).toBe(1);
    expect(toolbarOf(stage)).toBe(toolbar);
  });

  it("leaves the window destroyed when the owner did not ask to survive a close", () => {
    const stage = hiddenStage();
    const window = windowOf(stage);

    window.close();

    expect(windowOf(stage)).toBe(window);
    expect(window.isDestroyed()).toBe(true);
    expect(fake.FakeWindow.instances).toHaveLength(1);
  });

  it("does not re-create the window when the stage itself is closed", () => {
    const onWindowClosed = vi.fn();
    const stage = hiddenStage(onWindowClosed);
    stage.showForHuman("inactive");
    const window = windowOf(stage);
    const toolbar = toolbarOf(stage);

    stage.close();
    stage.close();

    expect(onWindowClosed).not.toHaveBeenCalled();
    expect(window.isDestroyed()).toBe(true);
    expect(fake.FakeWindow.instances).toHaveLength(1);
    expect(toolbar.destroyed).toBe(true);
    expect(stage.toolbar).toBeNull();
  });

  it("gives a stage that starts visible its toolbar right away", () => {
    const stage = new StageWindow({ width: 900, height: 600, showMode: "inactive", toolbar: true });
    const window = windowOf(stage);
    expect(stage.toolbar).not.toBeNull();
    expect(toolbarOf(stage).windows).toEqual([window]);
    expect(window.getContentBounds()).toEqual({ width: 900, height: 600 });
    expect(window.shownInactive).toBe(1);
  });

  it("destroys the page with the stage so its renderer does not outlive the session", () => {
    const stage = hiddenStage();
    const page = viewOf(stage.view).webContents as FakePage;

    stage.close();

    expect(page.destroyed).toBe(true);
  });

  it("does not re-host a page that was destroyed underneath the window", () => {
    const onWindowClosed = vi.fn();
    const stage = hiddenStage(onWindowClosed);
    stage.showForHuman("inactive");
    const window = windowOf(stage);
    const page = viewOf(stage.view).webContents as FakePage;

    page.close();
    window.close();

    expect(onWindowClosed).not.toHaveBeenCalled();
    expect(fake.FakeWindow.instances).toHaveLength(1);
    expect(window.isDestroyed()).toBe(true);
    expect(() => stage.showForHuman("inactive")).toThrow("页面已销毁");
  });

  it("closing a stage whose page is already gone stays a no-op for the page", () => {
    const stage = hiddenStage();
    const page = viewOf(stage.view).webContents as FakePage;
    page.close();

    expect(() => stage.close()).not.toThrow();
    expect(windowOf(stage).isDestroyed()).toBe(true);
  });
});

describe("StageWindow cascade placement", () => {
  const positionOf = (stage: StageWindow) => windowOf(stage).position;

  it("opens the windows on a secondary display when there is one, leaving the primary free", () => {
    fake.displays = [
      { id: 1, workArea: fake.workArea },
      { id: 2, workArea: { x: 1114, y: -1080, width: 1920, height: 1080 } },
    ];
    const first = hiddenStage();
    const second = hiddenStage();

    first.showForHuman("inactive");
    second.showForHuman("inactive");

    expect([first, second].map(positionOf)).toEqual([
      { x: 1624, y: -840 },
      { x: 1668, y: -796 },
    ]);
  });

  it("stacks each newly shown window one step down-right of the ones already showing", () => {
    const first = hiddenStage();
    const second = hiddenStage();
    const third = hiddenStage();

    first.showForHuman("inactive");
    second.showForHuman("inactive");
    third.showForHuman("inactive");

    expect([first, second, third].map(positionOf)).toEqual([
      { x: 306, y: 175 },
      { x: 350, y: 219 },
      { x: 394, y: 263 },
    ]);
  });

  it("hands a freed step to the next window instead of opening a fresh one", () => {
    const first = hiddenStage();
    const second = hiddenStage();
    const third = hiddenStage();
    [first, second, third].forEach((stage) => stage.showForHuman("inactive"));

    second.close();
    const fourth = hiddenStage();
    fourth.showForHuman("inactive");

    expect(positionOf(fourth)).toEqual({ x: 350, y: 219 });
  });

  it("brings a window the human closed back on the first free step", () => {
    const first = hiddenStage();
    const reshowing = hiddenStage(vi.fn());
    first.showForHuman("inactive");
    reshowing.showForHuman("inactive");

    windowOf(reshowing).close();
    reshowing.showForHuman("inactive");

    expect(positionOf(reshowing)).toEqual({ x: 350, y: 219 });
  });

  it("keeps hidden sessions that were never shown out of the cascade", () => {
    hiddenStage();
    hiddenStage();
    const shown = hiddenStage();

    shown.showForHuman("inactive");

    expect(positionOf(shown)).toEqual({ x: 306, y: 175 });
  });

  it("lets a shown-then-hidden window keep its step", () => {
    const first = hiddenStage();
    first.showForHuman("inactive");
    first.hide();
    const second = hiddenStage();
    second.showForHuman("inactive");

    expect(positionOf(second)).toEqual({ x: 350, y: 219 });

    first.showForHuman("inactive");
    expect(windowOf(first).positions).toEqual([[306, 175]]);
  });
});

describe("cascadePosition", () => {
  const workArea = { x: 0, y: 25, width: 1512, height: 900 };

  it("walks down-right, then up-left, stays inside the work area and wraps once every step is taken", () => {
    const size = { width: 900, height: 644 };
    const spots = Array.from({ length: 14 }, (_, slot) => cascadePosition(workArea, size, slot));

    // 横向放得下 6 级、纵向只有 2 级：先走完右下，再走左上
    expect(spots.slice(0, 8)).toEqual([
      { x: 306, y: 153 },
      { x: 350, y: 197 },
      { x: 394, y: 241 },
      { x: 438, y: 241 },
      { x: 482, y: 241 },
      { x: 526, y: 241 },
      { x: 570, y: 241 },
      { x: 262, y: 109 },
    ]);
    expect(new Set(spots.slice(0, 13).map((spot) => `${spot.x},${spot.y}`)).size).toBe(13);
    expect(spots[13]).toEqual(spots[0]);
    for (const spot of spots) {
      expect(spot.x).toBeGreaterThanOrEqual(workArea.x);
      expect(spot.x + size.width).toBeLessThanOrEqual(workArea.x + workArea.width);
      expect(spot.y).toBeGreaterThanOrEqual(workArea.y);
      expect(spot.y + size.height).toBeLessThanOrEqual(workArea.y + workArea.height);
    }
  });

  it("shrinks the step and skips an axis when the window nearly fills the work area", () => {
    // 窗口比工作区还高、横向只剩 72：只能左右各借 36
    const tight = { x: 0, y: 33, width: 1512, height: 884 };
    const size = { width: 1440, height: 944 };

    expect([0, 1, 2, 3].map((slot) => cascadePosition(tight, size, slot))).toEqual([
      { x: 36, y: 33 },
      { x: 72, y: 33 },
      { x: 0, y: 33 },
      { x: 36, y: 33 },
    ]);
  });

  it("leaves a window with no slack at all on the work area origin", () => {
    expect(cascadePosition({ x: 0, y: 33, width: 1440, height: 800 }, { width: 1440, height: 944 }, 4)).toEqual({
      x: 0,
      y: 33,
    });
  });
});
