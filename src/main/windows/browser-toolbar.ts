import {
  Menu,
  type BaseWindow,
  type MenuItemConstructorOptions,
  type WebContentsView,
} from "electron";
import type { BrowserToolbarState } from "../../shared/toolbar";

/** 窗口标题：页面标题 + 地址。地址只认 http(s)——data: 与 about: 不是给人读的。 */
export function formatWindowTitle(
  state: BrowserToolbarState,
  fallback = "Malo",
): string {
  const title = state.title.trim();
  const url = state.url.trim();
  const address = /^https?:\/\//i.test(url) ? url : "";
  // 页面还没给出标题时 Chromium 先拿地址当临时标题（形如 example.com/a）：只显示地址，别闪一下「地址 — 地址」
  const untitled = title === "" || (address !== "" && address.includes(`://${title}`));
  if (untitled) return `${address || title || fallback}`;
  return `${title}${address === "" ? "" : ` — ${address}`}`;
}

/**
 * 给人看的窗口工具条：原生标题栏 + 右键菜单，不占渲染进程。
 * 此前每个可见窗口顶上单独挂一条网页工具条，各养一个约 80 MB 的渲染进程；
 * Electron 里每个 WebContentsView 必然独占一个渲染进程（同源、同分区也不共享），省不掉只能拆。
 * 菜单只有翻页与页内编辑：没有地址栏，导航交给 agent，也没有给人发信号的交接项。
 */
export class BrowserToolbar {
  private window: BaseWindow | null;
  private readonly page: WebContentsView;
  private readonly fallbackTitle: string;
  private destroyed = false;

  constructor(
    page: WebContentsView,
    options: {
      window?: BaseWindow | null;
      fallbackTitle?: string;
    } = {},
  ) {
    this.page = page;
    this.window = options.window ?? null;
    this.fallbackTitle = options.fallbackTitle ?? "Malo";
    this.watchPage();
    this.syncTitle();
  }

  /** 页面视图换了一个窗口托管（人关掉原窗口后）：标题跟着挂到新窗口上。 */
  attachWindow(window: BaseWindow | null): void {
    this.window = window;
    this.syncTitle();
  }

  state(): BrowserToolbarState {
    const wc = this.page.webContents;
    if (!wc || wc.isDestroyed()) {
      return { url: "", title: "", canGoBack: false, canGoForward: false };
    }
    return {
      url: wc.getURL(),
      title: wc.getTitle(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
    };
  }

  /** 右键菜单：翻页 + 页内编辑。 */
  buildMenuTemplate(): MenuItemConstructorOptions[] {
    const s = this.state();
    return [
      { label: "后退", enabled: s.canGoBack, click: () => this.back() },
      { label: "前进", enabled: s.canGoForward, click: () => this.forward() },
      { label: "重新加载", click: () => this.reload() },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    ];
  }

  back(): void {
    const wc = this.page.webContents;
    if (this.alive() && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
  }

  forward(): void {
    const wc = this.page.webContents;
    if (this.alive() && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
  }

  reload(): void {
    if (this.alive()) this.page.webContents.reload();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    const wc = this.page.webContents;
    // BrowserView 销毁后 .webContents 是 undefined（不是 destroyed 对象），先判空再摘监听
    if (wc) {
      wc.removeListener("did-navigate", this.push);
      wc.removeListener("did-navigate-in-page", this.push);
      wc.removeListener("page-title-updated", this.push);
      wc.removeListener("context-menu", this.onContextMenu);
    }
    this.window = null;
  }

  private alive(): boolean {
    const wc = this.page.webContents;
    return !this.destroyed && wc !== undefined && !wc.isDestroyed();
  }

  private readonly push = (): void => this.syncTitle();

  private readonly onContextMenu = (event: { preventDefault(): void }): void => {
    event.preventDefault();
    if (this.destroyed || !this.window || this.window.isDestroyed()) return;
    Menu.buildFromTemplate(this.buildMenuTemplate()).popup({ window: this.window });
  };

  private watchPage(): void {
    const wc = this.page.webContents;
    if (!wc) return;
    wc.on("did-navigate", this.push);
    wc.on("did-navigate-in-page", this.push);
    wc.on("page-title-updated", this.push);
    wc.on("context-menu", this.onContextMenu);
  }

  private syncTitle(): void {
    if (this.destroyed || !this.window || this.window.isDestroyed()) return;
    this.window.setTitle(formatWindowTitle(this.state(), this.fallbackTitle));
  }
}
