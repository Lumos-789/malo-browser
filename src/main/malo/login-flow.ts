import { DemoError, isDemoError } from "../../shared/errors";
import type { MaloLightObservation, MaloLoginInput, MaloLoginResult } from "../../shared/malo";
import { sleep } from "../tools";
import { executeAction } from "./actions/run-action";
import { observePage } from "./observation";
import type { SessionInternals } from "./session-internals";
import { withTimeout } from "./timeouts";

export async function runLogin(session: SessionInternals, input: MaloLoginInput): Promise<MaloLoginResult> {
  session.assertOpen();
  session.touch();
  // watch 模式已删：调用方仍可能传旧值，宽类型比较后给出指向 watch 工具的 400
  const requested = input.mode as string | undefined;
  const requestedMode = requested ?? "auto";
  if (requested === "watch") {
    throw new DemoError(
      "E_BAD_REQUEST",
      "login 不再有 watch 模式：要把页面显示给人、由人自行登录，请调用 watch 工具；登录态落在会话指定的 profile 里",
    );
  }
  const extra = input as unknown as { focus?: unknown; keep_visible?: unknown };
  if (extra.focus !== undefined || extra.keep_visible !== undefined) {
    throw new DemoError(
      "E_BAD_REQUEST",
      "login 不接受 focus / keep_visible：watch 模式已删除，显示页面请用 watch 工具",
    );
  }
  if (requestedMode !== "auto" && requestedMode !== "password") {
    throw new DemoError("E_BAD_REQUEST", "login.mode 只能是 auto / password");
  }
  const hasCredentials =
    typeof input.username === "string" &&
    input.username !== "" &&
    typeof input.password === "string" &&
    input.password !== "";
  for (const field of [
    "username",
    "password",
    "username_selector",
    "password_selector",
    "submit_selector",
    "success_url_contains",
    "success_selector",
    "error_selector",
  ] as const) {
    if (input[field] !== undefined && typeof input[field] !== "string") {
      throw new DemoError("E_BAD_REQUEST", `login.${field} 必须是字符串`);
    }
  }
  if (!hasCredentials) {
    throw new DemoError(
      "E_BAD_REQUEST",
      requested === "password"
        ? "password 模式需要 username 和 password"
        : "login 现在只做密码登录，需要 username 和 password；要由人登录请调用 watch 工具显示页面，登录态落在 profile",
    );
  }
  const rawTimeout = Number(input.timeout_ms ?? 30_000);
  if (!Number.isFinite(rawTimeout) || rawTimeout < 1_000 || rawTimeout > 600_000) {
    throw new DemoError("E_BAD_REQUEST", "login.timeout_ms 必须是 1000-600000 的毫秒数");
  }
  await assertSelectorsParse(session, input);
  const timeoutMs = Math.floor(Math.max(1_000, Math.min(600_000, rawTimeout)));
  const initialUrl = session.stage.view.webContents.getURL();
  session.record("login.started", {
    mode: "password",
    profile: session.profile,
    has_username: typeof input.username === "string" && input.username !== "",
    has_password: typeof input.password === "string" && input.password !== "",
  });

  let attempts = 0;
  let waitReason = "timeout";
  let credentialsUsed = false;
  let passwordName: string | undefined;
  let beforeSubmit: LoginSample | null = null;
  let detachLeakGuard: () => void = () => undefined;
  try {
    const fields = await findLoginFields(session, input);
    passwordName = fields.password_name;
    if (fields.username === "" || fields.password === "") {
      waitReason = "login_fields_not_found";
    } else if (fields.unsafe_get) {
      waitReason = "unsafe_get_form";
    } else {
      let leaked = false;
      detachLeakGuard = attachPasswordUrlGuard(session, input.password!, passwordName, () => {
        leaked = true;
      });
      await executeAction(
        session,
        { type: "fill", selector: fields.username, text: input.username! },
        10_000,
      );
      credentialsUsed = true;
      await executeAction(
        session,
        { type: "fill", selector: fields.password, text: input.password! },
        10_000,
      );
      if (fields.submit === "") {
        waitReason = "submit_button_not_found";
      } else {
        beforeSubmit = await sampleLoginState(session, input);
        await executeAction(session, { type: "click", selector: fields.submit }, 10_000);
        if (leaked) waitReason = "unsafe_get_form";
      }
      if (waitReason !== "submit_button_not_found" && waitReason !== "unsafe_get_form") {
        const waited = await waitForLogin(session, input, initialUrl, timeoutMs, beforeSubmit, () => leaked);
        attempts = waited.attempts;
        waitReason = leaked ? "unsafe_get_form" : waited.reason;
      }
    }
  } catch (error) {
    if (isDemoError(error) && error.code === "E_SESSION_NOT_FOUND") throw error;
    waitReason = error instanceof Error ? error.message : String(error);
    session.record("login.action_error", { reason: waitReason });
  } finally {
    detachLeakGuard();
  }

  const ok = waitReason === "success";
  const observation = await observePage(session, "light", 2_000).catch(() => fallbackObservation(session));
  const safeUrl = scrubPasswordFromUrl(observation.url, input.password!, passwordName);
  const safeObservation = safeUrl === observation.url ? observation : { ...observation, url: safeUrl };
  session.record("login.finished", {
    mode: "password",
    ok,
    reason: waitReason,
    final_url: safeUrl,
  });
  return {
    mode: "password",
    ok,
    reason: waitReason,
    profile: session.profile,
    final_url: safeUrl,
    title: safeObservation.title,
    credentials_used: credentialsUsed,
    attempts,
    observation: safeObservation,
  };
}

const LOGIN_SELECTOR_FIELDS = [
  "username_selector",
  "password_selector",
  "submit_selector",
  "success_selector",
  "error_selector",
] as const;

// 非法选择器会让之后每次页面求值都抛 SyntaxError，被轮询里的 catch 吞掉后只剩一个超时，所以动凭据之前先验一次语法
async function assertSelectorsParse(session: SessionInternals, input: MaloLoginInput): Promise<void> {
  const selectors: Record<string, string> = {};
  for (const field of LOGIN_SELECTOR_FIELDS) {
    if (input[field]) selectors[field] = input[field];
  }
  if (Object.keys(selectors).length === 0) return;
  const invalid = await session.driver.evaluate<Array<{ field: string; reason: string }>>(`(() => {
    const selectors = ${JSON.stringify(selectors)};
    const invalid = [];
    for (const [field, selector] of Object.entries(selectors)) {
      try { document.querySelector(selector); }
      catch (error) { invalid.push({ field, reason: error.message }); }
    }
    return invalid;
  })()`);
  if (invalid.length > 0) {
    throw new DemoError(
      "E_BAD_REQUEST",
      `login 选择器语法错误：${invalid.map((item) => `${item.field}（${item.reason}）`).join("；")}`,
    );
  }
}

export type ResolvedLoginFields = {
  username: string;
  password: string;
  submit: string;
  password_name?: string;
  unsafe_get?: boolean;
};

export async function findLoginFields(
  session: SessionInternals,
  input: MaloLoginInput,
): Promise<ResolvedLoginFields> {
  return session.driver.evaluate(`(() => {
    const visible = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const pathFor = (el) => {
      const parts = [];
      let node = el;
      while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement) {
        let part = node.tagName.toLowerCase();
        const parent = node.parentElement;
        if (parent && parent.children) {
          const same = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
          if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
        }
        parts.unshift(part);
        node = parent;
      }
      return parts.length > 0 ? parts.join(" > ") : el.tagName.toLowerCase();
    };
    const selectorFor = (el) => {
      if (!el) return "";
      const candidates = [];
      if (el.getAttribute("data-demo-id")) candidates.push('[data-demo-id="' + CSS.escape(el.getAttribute("data-demo-id")) + '"]');
      if (el.id) candidates.push("#" + CSS.escape(el.id));
      const tag = el.tagName.toLowerCase();
      const name = el.getAttribute("name");
      if (name) candidates.push(tag + '[name="' + CSS.escape(name) + '"]');
      const autocomplete = el.getAttribute("autocomplete");
      if (autocomplete) candidates.push(tag + '[autocomplete="' + CSS.escape(autocomplete) + '"]');
      const type = el.getAttribute("type");
      if (type) candidates.push(tag + '[type="' + CSS.escape(type) + '"]');
      for (const candidate of candidates) {
        if (document.querySelector(candidate) === el) return candidate;
      }
      return pathFor(el);
    };
    const pickEl = (selectors) => {
      for (const selector of selectors) {
        for (const el of document.querySelectorAll(selector)) {
          if (visible(el)) return el;
        }
      }
      return null;
    };
    const givenUser = ${JSON.stringify(input.username_selector ?? "")};
    const givenPass = ${JSON.stringify(input.password_selector ?? "")};
    const givenSubmit = ${JSON.stringify(input.submit_selector ?? "")};
    const username = givenUser || "";
    const password = givenPass || "";
    const submit = givenSubmit || "";
    const userEl = username ? document.querySelector(username) : pickEl([
      'input[autocomplete="username"]',
      'input[type="email"]',
      'input[name*="user" i]',
      'input[name*="account" i]',
      'input[name*="login" i]',
      'input[id*="user" i]',
      'input[id*="account" i]',
      'input[type="text"]'
    ]);
    const passEl = password ? document.querySelector(password) : pickEl(['input[type="password"]']);
    const buttons = Array.from(document.querySelectorAll('button,input[type="submit"],[role="button"]'))
      .filter(visible);
    const named = buttons.find((el) => /登录|登入|sign in|log in|submit/i.test(el.innerText || el.value || ""));
    const submitEl = submit ? document.querySelector(submit) : (named || buttons[0] || null);
    const resolvedUser = username || (userEl ? selectorFor(userEl) : "");
    const resolvedPass = password || (passEl ? selectorFor(passEl) : "");
    const resolvedSubmit = submit || (submitEl ? selectorFor(submitEl) : "");
    const password_name = passEl && passEl.getAttribute ? (passEl.getAttribute("name") || "") : "";
    const form =
      (submitEl && submitEl.form) ||
      (passEl && passEl.form) ||
      (passEl && passEl.closest ? passEl.closest("form") : null);
    const btnMethod = submitEl && submitEl.getAttribute ? (submitEl.getAttribute("formmethod") || "").trim() : "";
    const formMethod = form && form.getAttribute ? (form.getAttribute("method") || "").trim() : "";
    const explicitMethod = btnMethod !== "" ? btnMethod : formMethod;
    const unsafe_get = password_name !== "" && explicitMethod.toLowerCase() === "get";
    return { username: resolvedUser, password: resolvedPass, submit: resolvedSubmit, password_name, unsafe_get };
  })()`);
}

function passwordVariants(password: string): string[] {
  const encoded = encodeURIComponent(password);
  const plusEncoded = encoded.replace(/%20/g, "+");
  return [...new Set([password, encoded, plusEncoded])].filter((item) => item !== "");
}

function scrubVariants(text: string, variants: readonly string[]): string {
  let out = text;
  for (const variant of variants) out = out.replaceAll(variant, "[redacted]");
  return out;
}

export function urlCarriesPassword(rawUrl: string, password: string, passwordName?: string): boolean {
  if (!rawUrl || !password) return false;
  const variants = passwordVariants(password);
  try {
    const parsed = new URL(rawUrl);
    for (const [key, value] of parsed.searchParams.entries()) {
      if (value === password || value.includes(password) || (passwordName && key === passwordName && value !== "")) {
        return true;
      }
    }
    return variants.some(
      (v) => parsed.hash.includes(v) || parsed.pathname.includes(v) || (v.length >= 4 && parsed.search.includes(v)),
    );
  } catch {
    return variants.some((v) => rawUrl.includes(v));
  }
}

export function scrubPasswordFromUrl(rawUrl: string, password: string, passwordName?: string): string {
  if (!rawUrl || !password) return rawUrl;
  const variants = passwordVariants(password);
  try {
    const parsed = new URL(rawUrl);
    let touched = false;
    for (const [key, value] of [...parsed.searchParams.entries()]) {
      if (value === password || value.includes(password) || (passwordName && key === passwordName && value !== "")) {
        parsed.searchParams.set(key, "[redacted]");
        touched = true;
      }
    }
    const scrubbedPath = scrubVariants(parsed.pathname, variants);
    if (scrubbedPath !== parsed.pathname) {
      parsed.pathname = scrubbedPath;
      touched = true;
    }
    const scrubbedHash = scrubVariants(parsed.hash, variants);
    if (scrubbedHash !== parsed.hash) {
      parsed.hash = scrubbedHash;
      touched = true;
    }
    const serialized = touched ? parsed.toString() : rawUrl;
    return scrubVariants(serialized, variants);
  } catch {
    return scrubVariants(rawUrl, variants);
  }
}

function attachPasswordUrlGuard(
  session: SessionInternals,
  password: string,
  passwordName: string | undefined,
  onBlocked: () => void,
): () => void {
  const wc = session.stage.view.webContents as unknown as {
    on?: (event: string, listener: (event: { preventDefault(): void }, target: string) => void) => void;
    off?: (event: string, listener: (event: { preventDefault(): void }, target: string) => void) => void;
    removeListener?: (event: string, listener: (event: { preventDefault(): void }, target: string) => void) => void;
  };
  if (typeof wc?.on !== "function") return () => undefined;
  const check = (kind: "navigation.blocked" | "navigation.redirect_blocked") =>
    (event: { preventDefault(): void }, target: string) => {
      if (!urlCarriesPassword(target, password, passwordName)) return;
      event.preventDefault();
      onBlocked();
      session.record(kind, {
        target: scrubPasswordFromUrl(target, password, passwordName),
        reason: "GET 表单提交会把密码带进 URL，已拦截",
      });
    };
  const onNavigate = check("navigation.blocked");
  const onRedirect = check("navigation.redirect_blocked");
  wc.on("will-navigate", onNavigate);
  wc.on("will-redirect", onRedirect);
  const detach = wc.off?.bind(wc) ?? wc.removeListener?.bind(wc);
  return () => {
    detach?.("will-navigate", onNavigate);
    detach?.("will-redirect", onRedirect);
  };
}

type LoginSample = {
  url: string;
  has_password: boolean;
  success: boolean;
  error_selector: boolean;
  /** 页面正文里命中的报错文案，按出现顺序，重复的只留一个 */
  error_texts: string[];
  /** 当前文档的身份：导航提交后换了文档，值就变了 */
  time_origin: number;
  text: string;
};

type LoginError = Pick<LoginSample, "error_selector" | "error_texts">;

const ERROR_TEXT_PATTERN =
  /密码错误|账号或密码|登录失败|验证码错误|请输入验证码|滑动验证|安全验证|Incorrect|Invalid credentials|Wrong password/i;

function loginSampleScript(input: MaloLoginInput): string {
  return `(() => {
    const visible = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const text = (document.body && document.body.innerText ? document.body.innerText : "").slice(0, 4000);
    const error_texts = [];
    for (const match of text.matchAll(/${ERROR_TEXT_PATTERN.source}/gi)) {
      if (!error_texts.includes(match[0])) error_texts.push(match[0]);
    }
    const successEl = ${input.success_selector ? `document.querySelector(${JSON.stringify(input.success_selector)})` : "null"};
    return {
      url: location.href,
      has_password: !!document.querySelector('input[type="password"]'),
      success: visible(successEl),
      error_selector: ${input.error_selector ? `!!document.querySelector(${JSON.stringify(input.error_selector)})` : "false"},
      error_texts,
      time_origin: performance.timeOrigin,
      text
    };
  })()`;
}

async function sampleLoginState(session: SessionInternals, input: MaloLoginInput): Promise<LoginSample | null> {
  return withTimeout(session.driver.evaluate<LoginSample>(loginSampleScript(input)), 800, "登录状态采样超时")
    .catch(() => null);
}

function errorOf(sample: LoginSample): LoginError {
  return { error_selector: sample.error_selector, error_texts: sample.error_texts };
}

function hasError(error: LoginError): boolean {
  return error.error_selector || error.error_texts.length > 0;
}

/** 这次采样相对上一次新出现的报错：残留的那几句消失不算，只有基线里没有的文案或 error_selector 新命中才算 */
function isNewError(error: LoginError, baseline: LoginError): boolean {
  return (
    error.error_texts.some((text) => !baseline.error_texts.includes(text)) ||
    (error.error_selector && !baseline.error_selector)
  );
}

function successMet(state: LoginSample, input: MaloLoginInput, initialUrl: string): boolean {
  if (input.success_selector) return state.success;
  if (input.success_url_contains) return state.url.includes(input.success_url_contains);
  return (
    !state.has_password &&
    (state.url !== initialUrl || /退出登录|退出|sign out|log out|dashboard|我的账号/i.test(state.text))
  );
}

export async function waitForLogin(
  session: SessionInternals,
  input: MaloLoginInput,
  initialUrl: string,
  timeoutMs: number,
  beforeSubmit: LoginSample | null,
  aborted?: () => boolean,
): Promise<{ attempts: number; reason: string }> {
  const deadline = Date.now() + timeoutMs;
  let attempts = 0;
  // 上一次看到的报错状态：先以提交前为准（提交前读不到就以第一次采样为准）
  let lastError = beforeSubmit ? errorOf(beforeSubmit) : null;
  while (Date.now() < deadline) {
    session.assertOpen();
    if (aborted?.()) return { attempts, reason: "unsafe_get_form" };
    attempts += 1;
    const state = await sampleLoginState(session, input);
    if (aborted?.()) return { attempts, reason: "unsafe_get_form" };
    if (state) {
      const error = errorOf(state);
      // 文档换新后同一句还在、登录表单也还在，说明是这次提交重新渲染出的报错
      const documentReplaced = beforeSubmit !== null && state.time_origin !== beforeSubmit.time_origin;
      if (
        hasError(error) &&
        ((lastError !== null && isNewError(error, lastError)) || (documentReplaced && state.has_password))
      ) {
        return { attempts, reason: "login_error" };
      }
      lastError = error;
      if (successMet(state, input, initialUrl)) return { attempts, reason: "success" };
    }
    await sleep(250);
  }
  // 等满了还留着报错：分不清是残留的还是这次又报了同一句，按页面上的报错回
  return { attempts, reason: lastError !== null && hasError(lastError) ? "login_error" : "timeout" };
}

export function fallbackObservation(session: SessionInternals): MaloLightObservation {
  const wc = session.stage.view.webContents;
  const alive = wc !== undefined && !wc.isDestroyed();
  return {
    url: alive ? wc.getURL() : "",
    title: alive ? wc.getTitle() : "",
    ready_state: "loading",
    loading: true,
    viewport: { width: 0, height: 0, dpr: 1 },
    dom: { elements: 0, interactive: 0, text_length: 0 },
    body_text: "",
  };
}
