import { DemoError } from "../../../shared/errors";
import { sleep } from "../../tools";
import type { PageContext } from "../frames";
import type { SessionInternals } from "../session-internals";
import type { ActionHandler } from "./run-action";

/** 每 100ms 在目标页面上下文里求值一次，直到为真或超时；至少检查一次（timeout_ms=0 时做即时检查）。 */
async function waitUntil(
  ctx: PageContext,
  expression: string,
  timeoutMs: number,
  describe: () => DemoError,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await ctx.evaluate<boolean>(expression)) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw describe();
    await sleep(Math.min(100, remaining));
  }
}

export const waitFor: ActionHandler<"wait_for"> = async (_session, ctx, action, timeoutMs) => {
  if (
    action.timeout_ms !== undefined &&
    (!Number.isFinite(action.timeout_ms) || action.timeout_ms < 0 || action.timeout_ms > 120_000)
  ) {
    throw new DemoError("E_UNSUPPORTED", "wait_for.timeout_ms 必须是 0-120000 的毫秒数");
  }
  const limit = action.timeout_ms ?? timeoutMs;
  const where = ctx.frame ? `（第 ${ctx.frame.index} 个 iframe）` : "";
  if (action.selector) {
    const state = action.state ?? "visible";
    if (state !== "attached" && state !== "visible" && state !== "hidden") {
      throw new DemoError("E_UNSUPPORTED", "wait_for.state 只能是 attached / visible / hidden");
    }
    await waitUntil(
      ctx,
      `(() => {
        const state = ${JSON.stringify(state)};
        const el = document.querySelector(${JSON.stringify(action.selector)});
        if (!el) return state === "hidden";
        if (state === "attached") return true;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const visible = style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
        return state === "visible" ? visible : !visible;
      })()`,
      limit,
      () => new DemoError("E_STEP_TIMEOUT", `${limit}ms 内元素未达到 ${state}：${action.selector}${where}`, {
        selector: action.selector,
        url: ctx.frame ? ctx.frame.url : undefined,
      }),
    );
    return `selector ${state}: ${action.selector}`;
  }
  if (action.text) {
    await waitUntil(
      ctx,
      `document.body && document.body.innerText.includes(${JSON.stringify(action.text)})`,
      limit,
      () => new DemoError("E_STEP_TIMEOUT", `${limit}ms 内页面未出现文本「${action.text}」${where}`),
    );
    return `text appeared: ${action.text}`;
  }
  throw new DemoError("E_UNSUPPORTED", "wait_for 需要 selector 或 text");
};

export const sleepAction: ActionHandler<"sleep"> = async (_session, _ctx, action) => {
  if (!Number.isFinite(action.ms) || action.ms < 0 || action.ms > 120_000) {
    throw new DemoError("E_UNSUPPORTED", "sleep.ms 必须是 0-120000 的毫秒数");
  }
  await sleep(action.ms);
  return `slept ${action.ms}ms`;
};

export const history: ActionHandler<"history"> = async (session, _ctx, action) => {
  if (action.action !== "back" && action.action !== "forward" && action.action !== "reload") {
    throw new DemoError("E_UNSUPPORTED", "history.action 只能是 back / forward / reload");
  }
  const history = session.stage.view.webContents.navigationHistory;
  if (action.action === "back") history.goBack();
  else if (action.action === "forward") history.goForward();
  else session.stage.view.webContents.reload();
  await sleep(300);
  return `history ${action.action}`;
};
