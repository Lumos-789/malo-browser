import { app, Menu, screen } from "electron";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { StageWindow } = require("../out/main/windows/stage-window.js");

// 自占一个临时的用户数据目录：不跟可能在跑的 daemon 共用同一个 profile 目录
app.setPath("userData", mkdtempSync(path.join(tmpdir(), "malo-toolbar-smoke-")));
// 关掉最后一个窗口不是退出：冒烟全程分批开关窗口
app.on("window-all-closed", () => {});

function log(line) {
  process.stdout.write(`${line}\n`);
}

// 任何一步卡住都要喊出卡在哪，不能让冒烟无声挂着
let step = "startup";
let watchdog = null;
function at(name) {
  step = name;
}
function armWatchdog() {
  watchdog = setTimeout(() => {
    log(JSON.stringify({ status: "failed", step, failures: [`smoke stalled at step "${step}"`] }));
    app.exit(2);
  }, 60_000);
}

// 冒烟里不弹真的原生菜单（会出现在屏幕上等人点掉）：记下弹的是哪份菜单即可
const pops = [];
Menu.prototype.popup = function popup(options) {
  pops.push({ window: options?.window, items: this.items });
};

async function startServer() {
  const pages = {
    "/a": "<!doctype html><title>one</title><h1>one</h1>",
    "/b": "<!doctype html><title>two</title><h1>two</h1>",
  };
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(pages[req.url] ?? "<!doctype html><title>other</title>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, url: (path) => `http://127.0.0.1:${port}${path}` };
}

async function waitFor(check, timeoutMs = 15000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

const rendererCount = () => app.getAppMetrics().filter((metric) => metric.type === "Tab").length;
// role 项的文字由系统按语言给（Cut 或 剪切），按 role 比
const menuShape = (items) =>
  items.filter((item) => item.type !== "separator").map((item) => item.role ?? item.label);
const itemNamed = (items, label) => items.find((item) => item.label === label);
const rightClick = (webContents) => {
  webContents.sendInputEvent({ type: "mouseEnter", x: 60, y: 40 });
  webContents.sendInputEvent({ type: "mouseMove", x: 60, y: 40 });
  webContents.sendInputEvent({ type: "mouseDown", button: "right", x: 60, y: 40, clickCount: 1 });
  webContents.sendInputEvent({ type: "mouseUp", button: "right", x: 60, y: 40, clickCount: 1 });
};

// 冒烟里出任何没预料到的错都要打印并退出：Electron 里一个没接住的 rejection 只会让脚本停在中途，进程无声挂着
function bail(error) {
  log(
    JSON.stringify({
      status: "failed",
      step,
      failures: [error instanceof Error ? error.stack ?? error.message : String(error)],
    }),
  );
  app.exit(1);
}
process.on("unhandledRejection", bail);

app.whenReady()
  .then(async () => {
      armWatchdog();
      app.dock?.hide();
      const { server, url } = await startServer();
      const failures = [];
      let rightClickPath = "real right-click";
      let renderersWithPage = 0;
      const stage = new StageWindow({
        width: 900,
        height: 640,
        showMode: "hidden",
        toolbar: true,
        title: "malo-browser - toolbar-smoke",
        partition: "toolbar-smoke",
      });
      const page = stage.view.webContents;

      page.on("render-process-gone", (_event, details) => failures.push(`main stage renderer gone: ${details.reason}`));

    try {
      at("hidden stage has no toolbar");
      // 隐藏窗口不带工具条：到第一次给人看时才建
      if (stage.toolbar !== null) failures.push("hidden stage created its toolbar eagerly");
      if (stage.window.getTitle() !== "malo-browser - toolbar-smoke") {
        failures.push(`title before the toolbar exists: ${JSON.stringify(stage.window.getTitle())}`);
      }

      at("load first page");
      await page.loadURL(url("/a"));
      await waitFor(() => rendererCount() === 1);
      if (stage.view.getBounds().height !== 640 || stage.view.getBounds().width !== 900) {
        failures.push(`page viewport ${JSON.stringify(stage.view.getBounds())} != 900x640`);
      }
      renderersWithPage = rendererCount();

      at("ensureToolbar adds no renderer");
      const bar = stage.ensureToolbar();
      if (bar === null) failures.push("ensureToolbar returned null for a toolbar-enabled stage");
      if (bar.view !== undefined) failures.push("toolbar still owns a WebContentsView");
      // 工具条是原生标题栏 + 右键菜单：建好之后进程里仍然只有页面自己那一个渲染进程
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (rendererCount() !== renderersWithPage) {
        failures.push(`toolbar brought the renderer count from ${renderersWithPage} to ${rendererCount()}`);
      }
      if (stage.view.getBounds().height !== 640) {
        failures.push(`page viewport shrank with the toolbar: ${JSON.stringify(stage.view.getBounds())}`);
      }

      // 标题 = 页面标题 + 地址
      if (stage.window.getTitle() !== `one — ${url("/a")}`) {
        failures.push(`title after load: ${JSON.stringify(stage.window.getTitle())}`);
      }
      at("title follows navigation");
      await page.loadURL(url("/b"));
      if (stage.window.getTitle() !== `two — ${url("/b")}`) {
        failures.push(`title after navigation: ${JSON.stringify(stage.window.getTitle())}`);
      }

      // 真右键弹出菜单（透明小窗口：隐藏窗口不派发右键菜单，又不能在人屏幕上冒出东西）
      at("real right-click opens the menu");
      const clickStage = new StageWindow({
        width: 120,
        height: 80,
        showMode: "ghost",
        toolbar: true,
        title: "malo-browser - click-smoke",
        partition: "toolbar-smoke-click",
      });
      // 隐形窗口也是真的窗口：缩到最小、停进主屏右下角，别挡在人正在操作的地方
      const work = screen.getPrimaryDisplay().workArea;
      clickStage.window.setPosition(work.x + work.width - 140, work.y + work.height - 120, false);
      await clickStage.view.webContents.loadURL(url("/a"));
      // 刚加载完渲染侧还没接上输入：等它停下再点（只等加载完成，不调 webContents.focus()——那会抢前台）
      await waitFor(() => !clickStage.view.webContents.isLoading());
      await new Promise((resolve) => setTimeout(resolve, 500));
      // 屏幕锁定时系统不向窗口派发输入：真实右键收不到就退回直接派发事件，并如实记下走的是哪条路
      rightClick(clickStage.view.webContents);
      let opened = await waitFor(() => pops.length > 0, 5000);
      if (!opened) {
        rightClickPath = "synthetic context-menu event (screen locked?)";
        clickStage.view.webContents.emit("context-menu", { preventDefault() {}, x: 40, y: 40 });
        opened = await waitFor(() => pops.length > 0, 5000);
      }
      clickStage.close();
      if (!opened) failures.push("neither a real right-click nor a context-menu event opened the menu");
      else {
        if (pops[0].window !== clickStage.window) failures.push("menu popped on a window other than the right-clicked one");
        // Electron 把 role 统一成小写：selectAll 存成 selectall
        const expected = ["完成", "暂停", "停止", "后退", "前进", "重新加载", "cut", "copy", "paste", "selectall"];
        if (menuShape(pops[0].items).join("|") !== expected.join("|")) {
          failures.push(`menu is ${menuShape(pops[0].items).join("|")}`);
        }
      }

      // 人给 agent 发信号：完成 / 暂停 / 继续 / 停止
      at("human signals");
      const signals = [];
      const signalStage = new StageWindow({
        width: 640,
        height: 480,
        showMode: "hidden",
        toolbar: true,
        title: "malo-browser - human-smoke",
        partition: "toolbar-smoke-human",
        onHumanSignal: (signal) => signals.push(signal),
      });
      await signalStage.view.webContents.loadURL(url("/a"));
      const signalBar = signalStage.ensureToolbar();
      let menu = signalBar.buildMenuTemplate();
      itemNamed(menu, "完成").click();
      itemNamed(menu, "暂停").click();
      if (!(await waitFor(() => signals.length >= 2)) || signals.slice(0, 2).join(",") !== "done,pause") {
        failures.push(`menu sent ${JSON.stringify(signals)} instead of done,pause`);
      }
      signalStage.setHumanState({ done: true, paused: false, stopped: false });
      if (signalStage.window.getTitle() !== `[已完成] one — ${url("/a")}`) {
        failures.push(`title after done: ${JSON.stringify(signalStage.window.getTitle())}`);
      }
      signalStage.setHumanState({ done: false, paused: true, stopped: false });
      menu = signalBar.buildMenuTemplate();
      if (itemNamed(menu, "暂停") !== undefined || itemNamed(menu, "继续") === undefined) {
        failures.push("暂停 did not turn into 继续 while paused");
      }
      if (signalStage.window.getTitle() !== `[已暂停] one — ${url("/a")}`) {
        failures.push(`title after pause: ${JSON.stringify(signalStage.window.getTitle())}`);
      }
      itemNamed(menu, "继续").click();
      if (!(await waitFor(() => signals.includes("resume")))) failures.push("继续 was not sent");
      signalStage.setHumanState({ done: false, paused: false, stopped: true });
      menu = signalBar.buildMenuTemplate();
      for (const label of ["完成", "暂停", "停止"]) {
        if (itemNamed(menu, label)?.enabled !== false) failures.push(`${label} stays enabled after stop`);
      }
      if (signalStage.window.getTitle() !== `[已停止] one — ${url("/a")}`) {
        failures.push(`title after stop: ${JSON.stringify(signalStage.window.getTitle())}`);
      }
      signalStage.close();

      // 翻页：后退 / 前进 / 重新加载
      at("back / forward / reload");
      menu = bar.buildMenuTemplate();
      if (itemNamed(menu, "前进").enabled !== false) failures.push("前进 is enabled with no forward history");
      itemNamed(menu, "后退").click();
      if (!(await waitFor(() => page.getURL() === url("/a")))) failures.push(`后退 did not go back: ${page.getURL()}`);
      itemNamed(bar.buildMenuTemplate(), "前进").click();
      if (!(await waitFor(() => page.getURL() === url("/b")))) failures.push(`前进 did not go forward: ${page.getURL()}`);
      await page.executeJavaScript("window.beforeReload = true");
      const reloaded = waitFor(
        () => new Promise((resolve) => page.once("did-finish-load", () => resolve(true))),
        10_000,
      );
      itemNamed(bar.buildMenuTemplate(), "重新加载").click();
      if (!(await reloaded)) failures.push("重新加载 did not finish loading");
      if ((await page.executeJavaScript("window.beforeReload")) === true) failures.push("重新加载 did not reload the page");

      // 人关掉窗口不等于结束会话：同一个页面视图换一个隐藏窗口接着托管，标题跟着走
      at("re-host after human close");
      let humanClosed = 0;
      const kept = new StageWindow({
        width: 640,
        height: 480,
        showMode: "hidden",
        toolbar: true,
        title: "malo-browser - rehost-smoke",
        partition: "toolbar-smoke-rehost",
        onWindowClosed: () => {
          humanClosed += 1;
        },
      });
      await kept.view.webContents.loadURL(url("/a"));
      const firstWindow = kept.window;
      const keptView = kept.view;
      kept.ensureToolbar();
      firstWindow.close();
      if (humanClosed !== 1) failures.push(`onWindowClosed called ${humanClosed} times, expected 1`);
      if (kept.window === firstWindow || kept.window.isDestroyed()) {
        failures.push("closing the window did not re-host the page view in a fresh window");
      }
      if (kept.view !== keptView) failures.push("page view was replaced when the window was re-created");
      if (kept.isVisible()) failures.push("re-hosted window should stay hidden");
      if (kept.view.getBounds().height !== 480) {
        failures.push(`page viewport changed across re-host: ${JSON.stringify(kept.view.getBounds())}`);
      }
      if (kept.window.getTitle() !== `one — ${url("/a")}`) {
        failures.push(`title was not carried to the re-hosted window: ${JSON.stringify(kept.window.getTitle())}`);
      }
      kept.close();
      if (kept.toolbar !== null) failures.push("toolbar outlived the stage it belonged to");

      at("renderers released");
      // 关掉的窗口渲染进程随之退净：最后只剩主舞台那一个
      if (!(await waitFor(() => rendererCount() === renderersWithPage, 5000))) {
        failures.push(`renderer count is ${rendererCount()} after the other stages closed, expected ${renderersWithPage}`);
      }
    } catch (error) {
      failures.push(error instanceof Error ? error.stack ?? error.message : String(error));
    } finally {
      clearTimeout(watchdog);
      stage.close();
      server.close();
    }

    if (failures.length > 0) {
      log(JSON.stringify({ status: "failed", rightClickPath, step, failures }));
      app.exit(1);
      return;
    }
    log(
      JSON.stringify({
        status: "passed",
        rightClickPath,
        renderersPerVisibleWindow: renderersWithPage,
        checks: [
          "hidden-stage-has-no-toolbar",
          "zero-extra-renderer",
          "page-viewport-unchanged",
          "title-follows-page",
          "right-click-menu",
          "human-signals",
          "title-shows-human-state",
          "back-forward-reload",
          "rehost-after-human-close",
        ],
      }),
    );
    app.exit(0);
  })
  .catch(bail);
