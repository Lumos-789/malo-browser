import { beforeEach, describe, expect, it, vi } from "vitest";
import { runLogin } from "../../src/main/malo/login-flow";
import type { SessionInternals } from "../../src/main/malo/session-internals";

const LOGIN_URL = "http://127.0.0.1/login";

// 假 session 与观测共用一份页面状态：观测读到的是此刻页面的地址
const { actions, page } = vi.hoisted(() => ({
  actions: [] as Array<{ type: string; selector?: string; text?: string }>,
  page: { url: "" },
}));

vi.mock("../../src/main/malo/actions/run-action", () => ({
  executeAction: vi.fn(async (_session: unknown, action: { type: string }) => {
    actions.push(action);
    return `${action.type} ok`;
  }),
}));

vi.mock("../../src/main/malo/observation", () => ({
  observePage: vi.fn(async () => ({
    url: page.url,
    title: "Dashboard",
    ready_state: "complete",
    loading: false,
    viewport: { width: 1280, height: 800, dpr: 1 },
    dom: { elements: 1, interactive: 1, text_length: 1 },
    body_text: "",
  })),
}));

type Fields = { username: string; password: string; submit: string };

type PageState = {
  /** 页面上自动识别到的登录字段；调用方给的选择器覆盖优先于它 */
  auto?: Fields;
  /** 提交之后页面所在的地址 */
  url?: string;
  hasPassword?: boolean;
  success?: boolean;
  errorSelector?: boolean;
  errorText?: string;
};

// findLoginFields 把调用方给的选择器内联进页面脚本（const username = "#x" || pick([...])）
function override(script: string, name: keyof Fields): string {
  const literal = new RegExp(`const ${name} = ("(?:[^"\\\\]|\\\\.)*") \\|\\|`).exec(script)?.[1];
  return literal ? (JSON.parse(literal) as string) : "";
}

function fakeSession(state: PageState) {
  page.url = state.url ?? LOGIN_URL;
  const auto = state.auto ?? { username: "#user", password: "#pass", submit: "#submit" };
  const evaluate = vi.fn(async (script: string) => {
    if (script.includes("const visible = (el) =>")) {
      return {
        username: override(script, "username") || auto.username,
        password: override(script, "password") || auto.password,
        submit: override(script, "submit") || auto.submit,
      };
    }
    return {
      url: page.url,
      has_password: state.hasPassword ?? false,
      success: state.success ?? false,
      error_selector: state.errorSelector ?? false,
      error_text: state.errorText ?? "",
      text: "",
    };
  });
  const record = vi.fn();
  const session = {
    profile: "work",
    stage: { view: { webContents: { getURL: () => LOGIN_URL } } },
    driver: { evaluate },
    record,
    assertOpen: vi.fn(),
    touch: vi.fn(),
  } as unknown as SessionInternals;
  return { session, evaluate, record };
}

beforeEach(() => {
  actions.length = 0;
});

describe("login：只剩密码模式", () => {
  it("识别字段、填一次性凭据、点提交，页面判定成功", async () => {
    const { session, evaluate, record } = fakeSession({ url: "http://127.0.0.1/dashboard", hasPassword: false });

    const result = await runLogin(session, { mode: "password", username: "demo", password: "s3cret" });

    expect(actions).toEqual([
      { type: "fill", selector: "#user", text: "demo" },
      { type: "fill", selector: "#pass", text: "s3cret" },
      { type: "click", selector: "#submit" },
    ]);
    expect(result).toMatchObject({
      mode: "password",
      ok: true,
      reason: "success",
      credentials_used: true,
      profile: "work",
      final_url: "http://127.0.0.1/dashboard",
      title: "Dashboard",
      attempts: 1,
    });
    // 结果里没有窗口字段，也不回显凭据
    expect(result).not.toHaveProperty("watch");
    expect(JSON.stringify(result)).not.toContain("s3cret");
    // 一次读登录字段，一次读到已登录
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(record.mock.calls.map(([type]) => type)).toEqual(["login.started", "login.finished"]);
    expect(record.mock.calls[0]?.[1]).toMatchObject({ mode: "password", has_username: true, has_password: true });
  });

  it("mode 省略与 auto 都走密码模式，选择器覆盖优先于自动识别", async () => {
    const { session, evaluate } = fakeSession({ hasPassword: true, success: true });

    await expect(
      runLogin(session, {
        mode: "auto",
        username: "demo",
        password: "s3cret",
        username_selector: "#account",
        password_selector: "#pin",
        submit_selector: "#go",
        success_selector: "[data-dashboard]",
      }),
    ).resolves.toMatchObject({ mode: "password", ok: true, reason: "success" });
    expect(actions.map((action) => action.selector)).toEqual(["#account", "#pin", "#go"]);
    // 读登录字段的脚本里只有选择器，凭据不进页面脚本
    expect(JSON.stringify(evaluate.mock.calls[0]?.[0])).not.toContain("s3cret");

    const bare = fakeSession({ url: "http://127.0.0.1/dashboard", hasPassword: false });
    await expect(runLogin(bare.session, { username: "demo", password: "s3cret" })).resolves.toMatchObject({
      mode: "password",
      ok: true,
    });
  });

  it("watch 模式已删除：400 指向 watch 工具，页面一下都不碰", async () => {
    const { session, evaluate } = fakeSession({});

    await expect(runLogin(session, { mode: "watch", timeout_ms: 180_000 } as never)).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining("login 不再有 watch 模式"),
    });
    expect(evaluate).not.toHaveBeenCalled();
    expect(actions).toEqual([]);
  });

  it("focus / keep_visible 是已删模式的遗留参数：400 指向 watch 工具", async () => {
    for (const extra of [{ focus: true }, { keep_visible: true }]) {
      const { session, evaluate } = fakeSession({});

      await expect(
        runLogin(session, { mode: "password", username: "demo", password: "s3cret", ...extra } as never),
      ).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
        message: expect.stringContaining("watch 工具"),
      });
      expect(evaluate).not.toHaveBeenCalled();
    }
    expect(actions).toEqual([]);
  });

  it("不带完整凭据直接 400，不退回任何别的登录方式", async () => {
    for (const input of [{}, { mode: "auto" }, { username: "demo" }, { password: "s3cret" }]) {
      const { session, evaluate } = fakeSession({});

      await expect(runLogin(session, input)).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
        message: expect.stringContaining("password 模式需要 username 和 password"),
      });
      expect(evaluate).not.toHaveBeenCalled();
    }
    expect(actions).toEqual([]);
  });

  it("错误凭据：读到页面报错文案就判 login_error，不空转重试", async () => {
    const { session, evaluate } = fakeSession({ hasPassword: true, errorText: "Invalid credentials" });

    const result = await runLogin(session, { username: "demo", password: "wrong" });

    expect(result).toMatchObject({ mode: "password", ok: false, reason: "login_error", credentials_used: true });
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it("页面上找不到登录字段：不输入任何东西，reason 如实回报", async () => {
    const { session, evaluate } = fakeSession({ auto: { username: "", password: "", submit: "" } });

    const result = await runLogin(session, { username: "demo", password: "s3cret" });

    expect(result).toMatchObject({ ok: false, reason: "login_fields_not_found", attempts: 0 });
    expect(actions).toEqual([]);
    expect(evaluate).toHaveBeenCalledOnce();
  });
});
