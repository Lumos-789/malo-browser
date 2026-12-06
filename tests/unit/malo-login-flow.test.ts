import vm from "node:vm";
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
  /** 测试点名「浏览器解析不了」的选择器 */
  badSelectors?: string[];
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
    // 选择器语法预检的页面脚本原样执行：假 document 只会解析选择器，点名的非法选择器让它像浏览器一样抛
    if (script.includes("const selectors = ")) {
      return vm.runInNewContext(script, {
        document: {
          querySelector(selector: string) {
            if ((state.badSelectors ?? []).includes(selector)) {
              throw new Error(
                `Failed to execute 'querySelector' on 'Document': '${selector}' is not a valid selector.`,
              );
            }
            return {};
          },
        },
      });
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

  it("不带完整凭据直接 400，不退回任何别的登录方式；缺省与 auto 指向 watch 工具", async () => {
    for (const input of [{}, { mode: "auto" }, { username: "demo" }, { password: "s3cret" }]) {
      const { session, evaluate } = fakeSession({});

      await expect(runLogin(session, input)).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
        message: expect.stringContaining("要由人登录请调用 watch 工具显示页面"),
      });
      expect(evaluate).not.toHaveBeenCalled();
    }
    // 显式要 password 模式：原本的说明
    for (const input of [{ mode: "password" }, { mode: "password", username: "demo" }]) {
      const { session, evaluate } = fakeSession({});

      await expect(runLogin(session, input)).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
        message: expect.stringContaining("password 模式需要 username 和 password"),
      });
      expect(evaluate).not.toHaveBeenCalled();
    }
    expect(actions).toEqual([]);
  });

  it("调用方给的选择器语法非法：400 点名字段，不填凭据、不点提交、不记 login.started", async () => {
    const fields = [
      "username_selector",
      "password_selector",
      "submit_selector",
      "success_selector",
      "error_selector",
    ] as const;
    for (const field of fields) {
      const { session, evaluate, record } = fakeSession({ badSelectors: ["[[["] });

      await expect(
        runLogin(session, { username: "demo", password: "s3cret", [field]: "[[[" }),
      ).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
        message: expect.stringContaining(`login 选择器语法错误：${field}`),
      });
      expect(actions).toEqual([]);
      expect(record).not.toHaveBeenCalled();
      // 页面只被问了一次选择器语法，脚本里只有选择器，凭据没进页面
      expect(evaluate).toHaveBeenCalledOnce();
      expect(JSON.stringify(evaluate.mock.calls)).not.toContain("s3cret");
    }

    // 几个都非法：一次点名
    const { session } = fakeSession({ badSelectors: ["[[[", " ]]"] });
    await expect(
      runLogin(session, { username: "demo", password: "s3cret", success_selector: "[[[", error_selector: " ]]" }),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringMatching(/login 选择器语法错误：success_selector.*error_selector/),
    });
  });

  it("选择器合法：语法预检通过后照常登录", async () => {
    const { session, evaluate } = fakeSession({ hasPassword: true, success: true });

    await expect(
      runLogin(session, { username: "demo", password: "s3cret", success_selector: "[data-dashboard]" }),
    ).resolves.toMatchObject({ ok: true, reason: "success" });
    expect(evaluate.mock.calls[0]?.[0]).toContain('"success_selector":"[data-dashboard]"');
    expect(actions.map((action) => action.type)).toEqual(["fill", "fill", "click"]);
  });

  it("timeout_ms 的上下界在页面之外就拦下：600000 收，600001 拒", async () => {
    const accepted = fakeSession({ success: true });
    await expect(
      runLogin(accepted.session, { username: "demo", password: "s3cret", timeout_ms: 600_000, success_selector: "#ok" }),
    ).resolves.toMatchObject({ ok: true });
    expect(accepted.record.mock.calls.map(([type]) => type)).toContain("login.started");

    // 假时钟：万一这个值漏过了范围检查，登录会真的等满 600 秒，那时结果就不是拒绝而是 ok:false
    vi.useFakeTimers();
    try {
      const rejected = fakeSession({});
      let outcome: unknown = "still waiting";
      void runLogin(rejected.session, { username: "demo", password: "s3cret", timeout_ms: 600_001 }).then(
        () => {
          outcome = "resolved";
        },
        (error: unknown) => {
          outcome = error;
        },
      );

      await vi.advanceTimersByTimeAsync(600_001);
      expect(outcome).toMatchObject({
        code: "E_BAD_REQUEST",
        message: expect.stringContaining("1000-600000"),
      });
      expect(rejected.evaluate).not.toHaveBeenCalled();
      expect(rejected.record).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("密码框还在、只有 URL 变了：不算登录成功", async () => {
    vi.useFakeTimers();
    try {
      const { session } = fakeSession({ url: "http://127.0.0.1/after-click", hasPassword: true });
      const pending = runLogin(session, { username: "demo", password: "s3cret", timeout_ms: 1_000 });

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toMatchObject({ ok: false, reason: "timeout" });
    } finally {
      vi.useRealTimers();
    }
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
