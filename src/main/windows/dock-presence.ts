import { readFileSync } from "node:fs";
import path from "node:path";
import { app, nativeImage, type BaseWindow, type Dock, type NativeImage } from "electron";

const DOCK_ICON = path.join(__dirname, "../../../resources/app-icon.png");

// daemon 以 accessory 策略运行，纯后台时 Dock 无图标；但人眼可见的窗口必须找得回来：
// 有可见窗口期间亮出 Dock 图标（用户点它才把窗口调前，进程自身从不 activate），
// 窗口全部收起后图标自动隐藏。
let dynamic = false;
let activateHooked = false;
let dockIconShown = false;
let icon: NativeImage | null = null;
const visible = new Set<BaseWindow>();

// `electron .` 直跑时进程顶的是 Electron 自带图标。先缩到 512：交给系统从 1024 直接缩到
// Dock 尺寸，像素画的细线会出锯齿。
function dockIcon(): NativeImage {
  icon ??= nativeImage.createFromBuffer(readFileSync(DOCK_ICON)).resize({ width: 512 });
  return icon;
}

function setDockIcon(dock: Dock): void {
  try {
    dock.setIcon(dockIcon());
  } catch (error) {
    // 图标是给人看的装饰：设不上只记日志，不能带走所有 agent 的会话
    console.error(`[malo-browser] 设置 Dock 图标失败：${(error as Error)?.message ?? String(error)}`);
  }
}

function syncDock(): void {
  const dock = app.dock;
  if (!dock) return;
  for (const window of visible) {
    if (window.isDestroyed()) visible.delete(window);
  }
  if (visible.size > 0 && !dockIconShown) {
    dockIconShown = true;
    // 从后台态切回 Dock 那一下，系统会把图标重置成 app 自带的：亮出之后必须重设
    void Promise.resolve(dock.show()).catch(() => undefined).then(() => setDockIcon(dock));
  } else if (visible.size === 0 && dockIconShown) {
    dockIconShown = false;
    dock.hide();
  }
}

export function applyDockIcon(): void {
  const dock = app.dock;
  if (dock) setDockIcon(dock);
}

export function initDockPresence(options: { dynamic: boolean }): void {
  dynamic = options.dynamic && app.dock !== undefined;
  if (!dynamic || activateHooked) return;
  activateHooked = true;
  app.on("activate", () => {
    for (const window of visible) {
      if (!window.isDestroyed()) window.focus();
    }
  });
}

export function dockPresenceShown(window: BaseWindow): void {
  if (!dynamic || window.isDestroyed()) return;
  if (!visible.has(window)) {
    visible.add(window);
    window.once("closed", () => dockPresenceHidden(window));
  }
  syncDock();
}

export function dockPresenceHidden(window: BaseWindow): void {
  if (!dynamic) return;
  if (!visible.delete(window)) return;
  syncDock();
}
