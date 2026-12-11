import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DemoError } from "../../src/shared/errors";
import { executeAction } from "../../src/main/malo/actions/run-action";
import { runLogin } from "../../src/main/malo/login-flow";
import type { SessionInternals } from "../../src/main/malo/session-internals";

const LOGIN_URL = "http://127.0.0.1/login";
const SUCCESS_URL = "http://127.0.0.1/dashboard";
const INVALID = "Invalid credentials";

// 假 session 与观测共用一份页面状态：观测读到的是最后一次采样时页面的地址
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

/** 一次登录状态采样在页面脚本里的返回值 */
type Sample = {
  url: string;
  has_password: boolean;
  success: boolean;
  error_selector: boolean;
  error_texts: string[];
  time_origin: number;
  text: string;
};

type SampleOverride = Partial<Sample> | ((info: { actionsSoFar: number }) => Partial<Sample>);

type PageState = {
  /** 页面上自动识别到的登录字段；调用方给的选择器覆盖优先于它 */
  auto?: Fields & { password_name?: string; unsafe_get?: boolean };
  /** 整个过程中都不变的页面状态 */
  url?: string;
  hasPassword?: boolean;
  success?: boolean;
  errorSelector?: boolean;
  errorTexts?: string[];
  text?: string;
  /** 点提交之前（读完字段、填完凭据）页面的状态：login 在这时读一次基线 */
  before?: SampleOverride;
  /**
   * 提交之后逐次采样读到的状态。给数组就是一次采样一个（最后一个一直沿用）；
   * 不给就一直是 PageState 里那份不变的状态
   */
  after?: SampleOverride[];
  /** 点提交前那次读取失败（页面脚本超时或抛错） */
  failBaseline?: boolean;
  /** 测试点名「浏览器解析不了」的选择器 */
  badSelectors?: string[];
};

// findLoginFields 把调用方给的选择器内联进页面脚本
function override(script: string, name: keyof Fields): string {
  const map: Record<keyof Fields, string> = { username: "givenUser", password: "givenPass", submit: "givenSubmit" };
  const literal = (
    new RegExp(`const ${map[name]} = ("(?:[^"\\\\]|\\\\.)*");`).exec(script) ??
    new RegExp(`const ${name} = ("(?:[^"\\\\]|\\\\.)*") \\|\\|`).exec(script)
  )?.[1];
  return literal ? (JSON.parse(literal) as string) : "";
}

const LOGIN_DOC = 1;
const AFTER_LOGIN_DOC = 2;
const isSampleScript = (script: string) => script.includes("time_origin: performance.timeOrigin");

function fakeSession(state: PageState) {
  page.url = state.url ?? LOGIN_URL;
  const auto = state.auto ?? { username: "#user", password: "#pass", submit: "#submit" };
  const sample = (given: SampleOverride | undefined): Sample => {
    const resolved = typeof given === "function" ? given({ actionsSoFar: actions.length }) : (given ?? {});
    return {
      url: page.url,
      has_password: state.hasPassword ?? false,
      success: state.success ?? false,
      error_selector: state.errorSelector ?? false,
      error_texts: state.errorTexts ?? [],
      time_origin: LOGIN_DOC,
      text: state.text ?? "",
      ...resolved,
    };
  };
  let afterReads = 0;
  const navHandlers = new Map<string, Array<(event: { preventDefault(): void }, target: string) => void>>();
  const webContents = {
    getURL: () => LOGIN_URL,
    on: vi.fn((event: string, listener: (event: { preventDefault(): void }, target: string) => void) => {
      const list = navHandlers.get(event) ?? [];
      list.push(listener);
      navHandlers.set(event, list);
    }),
    off: vi.fn((event: string, listener: (event: { preventDefault(): void }, target: string) => void) => {
      const list = navHandlers.get(event);
      if (!list) return;
      const idx = list.indexOf(listener);
      if (idx >= 0) list.splice(idx, 1);
    }),
    fire(event: string, target: string) {
      const ev = { preventDefault: vi.fn() };
      for (const listener of [...(navHandlers.get(event) ?? [])]) listener(ev, target);
      return ev;
    },
    listenerCount(event: string) {
      return navHandlers.get(event)?.length ?? 0;
    },
  };
  const evaluate = vi.fn(async (script: string) => {
    if (script.includes("const visible = (el) =>") && script.includes("unsafe_get")) {
      return {
        username: override(script, "username") || auto.username,
        password: override(script, "password") || auto.password,
        submit: override(script, "submit") || auto.submit,
        password_name: auto.password_name ?? "password",
        unsafe_get: auto.unsafe_get ?? false,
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
    if (isSampleScript(script)) {
      // 第一次是点提交之前读的基线，之后是提交后的逐次采样
      const current = afterReads === 0 ? sample(state.before) : sample(state.after?.[Math.min(afterReads - 1, (state.after?.length ?? 1) - 1)]);
      afterReads += 1;
      if (afterReads === 1 && state.failBaseline) throw new Error("登录状态采样超时");
      page.url = current.url;
      return current;
    }
    throw new Error(`测试没料到这段页面脚本：${script.slice(0, 80)}`);
  });
  const record = vi.fn();
  const session = {
    profile: "work",
    stage: { view: { webContents } },
    driver: { evaluate },
    record,
    assertOpen: vi.fn(),
    touch: vi.fn(),
  } as unknown as SessionInternals;
  return { session, evaluate, record, webContents };
}

const credentials = { username: "demo", password: "s3cret" };

/** 残留着上一次失败报错的登录页，在导航提交之前一直是这样 */
const staleErrorPage: Partial<Sample> = { url: LOGIN_URL, has_password: true, error_texts: [INVALID] };
const successPage: Partial<Sample> = { url: SUCCESS_URL, has_password: false, error_texts: [], time_origin: AFTER_LOGIN_DOC };

async function settle<T>(pending: Promise<T>, ms = 300): Promise<T> {
  await vi.advanceTimersByTimeAsync(ms);
  return pending;
}

/** 上一次失败留下的报错：提交前读到的基线与提交后头几次采样都是它 */
const retrying = (after: SampleOverride[]): PageState => ({ before: staleErrorPage, after });

beforeEach(() => {
  actions.length = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("login：只剩密码模式", () => {
  it("识别字段、填一次性凭据、点提交，页面判定成功", async () => {
    const { session, evaluate, record } = fakeSession({ url: SUCCESS_URL, hasPassword: false });

    const result = (await settle(runLogin(session, { mode: "password", ...credentials }))) as Record<
      string,
      unknown
    >;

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
      final_url: SUCCESS_URL,
      title: "Dashboard",
      attempts: 1,
    });
    // 结果里没有窗口字段，也不回显凭据
    expect(result).not.toHaveProperty("watch");
    expect(JSON.stringify(result)).not.toContain("s3cret");
    // 一次读登录字段，一次点提交前读基线，一次读到已登录
    expect(evaluate).toHaveBeenCalledTimes(3);
    expect(record.mock.calls.map(([type]) => type)).toEqual(["login.started", "login.finished"]);
    expect(record.mock.calls[0]?.[1]).toMatchObject({ mode: "password", has_username: true, has_password: true });
  });

  it("基线在填完凭据之后、点提交之前读", async () => {
    const { session, evaluate } = fakeSession({ url: SUCCESS_URL, hasPassword: false });

    await settle(runLogin(session, credentials));

    const types = actions.map((action) => action.type);
    expect(types).toEqual(["fill", "fill", "click"]);
    // evaluate 的第二次调用是基线：它排在两次 fill 之后、click 之前
    const baselineOrder = evaluate.mock.invocationCallOrder[1];
    const [fillOne, fillTwo, click] = vi.mocked(executeAction).mock.invocationCallOrder;
    expect(baselineOrder).toBeGreaterThan(fillOne);
    expect(baselineOrder).toBeGreaterThan(fillTwo);
    expect(baselineOrder).toBeLessThan(click);
  });

  it("mode 省略与 auto 都走密码模式，选择器覆盖优先于自动识别", async () => {
    const { session, evaluate } = fakeSession({ hasPassword: true, success: true });

    await expect(
      settle(
        runLogin(session, {
          mode: "auto",
          ...credentials,
          username_selector: "#account",
          password_selector: "#pin",
          submit_selector: "#go",
          success_selector: "[data-dashboard]",
        }),
      ),
    ).resolves.toMatchObject({ mode: "password", ok: true, reason: "success" });
    expect(actions.map((action) => action.selector)).toEqual(["#account", "#pin", "#go"]);
    // 读登录字段的脚本里只有选择器，凭据不进页面脚本
    expect(JSON.stringify(evaluate.mock.calls[0]?.[0])).not.toContain("s3cret");

    const bare = fakeSession({ url: SUCCESS_URL, hasPassword: false });
    await expect(settle(runLogin(bare.session, credentials))).resolves.toMatchObject({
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
        runLogin(session, { mode: "password", ...credentials, ...extra } as never),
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

      await expect(runLogin(session, { ...credentials, [field]: "[[[" })).rejects.toMatchObject({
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
      runLogin(session, { ...credentials, success_selector: "[[[", error_selector: " ]]" }),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringMatching(/login 选择器语法错误：success_selector.*error_selector/),
    });
  });

  it("选择器合法：语法预检通过后照常登录", async () => {
    const { session, evaluate } = fakeSession({ hasPassword: true, success: true });

    await expect(
      settle(runLogin(session, { ...credentials, success_selector: "[data-dashboard]" })),
    ).resolves.toMatchObject({ ok: true, reason: "success" });
    expect(evaluate.mock.calls[0]?.[0]).toContain('"success_selector":"[data-dashboard]"');
    expect(actions.map((action) => action.type)).toEqual(["fill", "fill", "click"]);
  });

  it("timeout_ms 的上下界在页面之外就拦下：600000 收，600001 拒", async () => {
    const accepted = fakeSession({ success: true });
    await expect(
      settle(runLogin(accepted.session, { ...credentials, timeout_ms: 600_000, success_selector: "#ok" })),
    ).resolves.toMatchObject({ ok: true });
    expect(accepted.record.mock.calls.map(([type]) => type)).toContain("login.started");

    // 万一这个值漏过了范围检查，登录会真的等满 600 秒，那时结果就不是拒绝而是 ok:false
    const rejected = fakeSession({});
    let outcome: unknown = "still waiting";
    void runLogin(rejected.session, { ...credentials, timeout_ms: 600_001 }).then(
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
  });

  it("密码框还在、只有 URL 变了：不算登录成功", async () => {
    const { session } = fakeSession({ url: "http://127.0.0.1/after-click", hasPassword: true });
    const pending = runLogin(session, { ...credentials, timeout_ms: 1_000 });

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toMatchObject({ ok: false, reason: "timeout" });
  });

  it("会话在登录动作期间被关闭时直接抛 E_SESSION_NOT_FOUND，不吞成 ok=false", async () => {
    const { session, record } = fakeSession({});
    vi.mocked(executeAction).mockRejectedValueOnce(
      new DemoError("E_SESSION_NOT_FOUND", "session 在操作进行中被关闭：s1"),
    );

    await expect(runLogin(session, credentials)).rejects.toMatchObject({
      code: "E_SESSION_NOT_FOUND",
    });
    expect(record.mock.calls.map(([type]) => type)).toEqual(["login.started"]);
  });

  it("页面上找不到登录字段：不输入任何东西，credentials_used 为 false，reason 如实回报", async () => {
    const { session, evaluate } = fakeSession({ auto: { username: "", password: "", submit: "" } });

    const result = await runLogin(session, credentials);

    expect(result).toMatchObject({
      ok: false,
      reason: "login_fields_not_found",
      credentials_used: false,
      attempts: 0,
    });
    expect(actions).toEqual([]);
    expect(evaluate).toHaveBeenCalledOnce();
  });

  it("显式 GET 登录表单且密码框带 name：提交前直接拒绝 unsafe_get_form，credentials_used 为 false", async () => {
    const { session, record } = fakeSession({
      auto: { username: "#user", password: "#pass", submit: "#submit", password_name: "password", unsafe_get: true },
    });

    const result = await runLogin(session, credentials);

    expect(result).toMatchObject({
      ok: false,
      reason: "unsafe_get_form",
      credentials_used: false,
      attempts: 0,
    });
    expect(actions).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("s3cret");
    expect(JSON.stringify(record.mock.calls)).not.toContain("s3cret");
  });

  it("未写 method 的默认 GET 表单提交把密码带进 URL：will-navigate 拦截并回 unsafe_get_form，事件与结果零明文", async () => {
    const { session, record, webContents } = fakeSession({ url: LOGIN_URL, hasPassword: true });
    vi.mocked(executeAction).mockImplementationOnce(async (_s, action) => {
      actions.push(action);
      return "fill ok";
    }).mockImplementationOnce(async (_s, action) => {
      actions.push(action);
      return "fill ok";
    }).mockImplementationOnce(async (_s, action) => {
      actions.push(action);
      const navEvent = webContents.fire("will-navigate", "http://127.0.0.1/dashboard?username=demo&password=s3cret");
      expect(navEvent.preventDefault).toHaveBeenCalledOnce();
      return "click ok";
    });

    const result = await runLogin(session, credentials);

    expect(result).toMatchObject({
      ok: false,
      reason: "unsafe_get_form",
      credentials_used: true,
      attempts: 0,
    });
    expect(webContents.listenerCount("will-navigate")).toBe(0);
    expect(webContents.listenerCount("will-redirect")).toBe(0);
    expect(JSON.stringify(result)).not.toContain("s3cret");
    expect(JSON.stringify(record.mock.calls)).not.toContain("s3cret");
  });
});

describe("login：报错判定只认这次提交之后出现的", () => {
  it("错误凭据：提交后页面出现报错文案就判 login_error，不空转重试", async () => {
    // 导航提交前页面还是干净的，提交后换了一份带报错的文档
    const { session, evaluate } = fakeSession({
      hasPassword: true,
      after: [{ error_texts: [] }, { error_texts: [INVALID], time_origin: AFTER_LOGIN_DOC }],
    });

    const result = await settle(runLogin(session, { ...credentials, password: "wrong" }));

    expect(result).toMatchObject({ mode: "password", ok: false, reason: "login_error", credentials_used: true });
    expect(result.attempts).toBe(2);
    // 读字段一次、提交前基线一次、采样两次
    expect(evaluate).toHaveBeenCalledTimes(4);
  });

  it("报错换成另一句也是 login_error", async () => {
    const { session } = fakeSession({
      before: { has_password: true, error_texts: ["密码错误"] },
      after: [{ error_texts: ["密码错误"] }, { error_texts: ["验证码错误"] }],
    });

    await expect(settle(runLogin(session, { ...credentials, password: "wrong" }))).resolves.toMatchObject({
      ok: false,
      reason: "login_error",
      attempts: 2,
    });
  });

  it("这次提交新出现的报错仍然优先于成功条件（行为不变）", async () => {
    for (const extra of [{}, { success_selector: "#ok" }]) {
      const { session } = fakeSession({ after: [{ success: true, error_texts: [INVALID] }] });

      await expect(settle(runLogin(session, { ...credentials, ...extra }))).resolves.toMatchObject({
        ok: false,
        reason: "login_error",
        attempts: 1,
      });
    }
  });

  it("同一页面上一次失败的报错还留着，用对凭据重试：第一次采样读到的是残留文案，不算失败", async () => {
    // 实测：点了提交后页面还在 /login、报错文案还在，导航提交后才换成成功页
    const { session } = fakeSession(retrying([staleErrorPage, successPage]));

    const result = await settle(runLogin(session, credentials));

    expect(result).toMatchObject({ ok: true, reason: "success", final_url: SUCCESS_URL, attempts: 2 });
  });

  it("带了 success_selector：残留文案同样不算，等选择器出现才算成功", async () => {
    const { session } = fakeSession(retrying([staleErrorPage, { ...successPage, success: true }]));

    await expect(
      settle(runLogin(session, { ...credentials, success_selector: "#welcome" })),
    ).resolves.toMatchObject({ ok: true, reason: "success", attempts: 2 });
  });

  it("带了 success_url_contains：残留文案同样不算，等地址变了才算成功", async () => {
    const { session } = fakeSession(
      retrying([staleErrorPage, { ...successPage, url: "http://127.0.0.1/success" }]),
    );

    await expect(
      settle(runLogin(session, { ...credentials, success_url_contains: "/success" })),
    ).resolves.toMatchObject({ ok: true, reason: "success", attempts: 2 });
  });

  it("残留文案下重试又是错误凭据，服务端重新渲染出同一句：换了文档，就是这次的报错", async () => {
    const { session } = fakeSession(retrying([staleErrorPage, { ...staleErrorPage, time_origin: AFTER_LOGIN_DOC }]));

    await expect(settle(runLogin(session, { ...credentials, password: "wrong" }))).resolves.toMatchObject({
      ok: false,
      reason: "login_error",
      attempts: 2,
    });
  });

  it("换了文档、同一句还在但登录表单没了、成功条件晚一步才出现：不判失败，等到成功条件", async () => {
    // 成功页是前端渲染的壳：服务端先吐出带静态文案的骨架，#welcome 要等脚本跑起来才有
    const { session } = fakeSession(
      retrying([
        staleErrorPage,
        { ...staleErrorPage, url: SUCCESS_URL, has_password: false, time_origin: AFTER_LOGIN_DOC },
        { ...successPage, error_texts: [INVALID], success: true },
      ]),
    );

    await expect(
      settle(runLogin(session, { ...credentials, success_selector: "#welcome" }), 600),
    ).resolves.toMatchObject({ ok: true, reason: "success", final_url: SUCCESS_URL, attempts: 3 });
  });

  it("换了文档、同一句还在、登录表单没了、成功条件始终没出现：等满了按页面上的报错回", async () => {
    const { session } = fakeSession(
      retrying([{ ...staleErrorPage, has_password: false, time_origin: AFTER_LOGIN_DOC }]),
    );
    let outcome: unknown = "still waiting";
    void runLogin(session, { ...credentials, success_selector: "#welcome", timeout_ms: 1_000 }).then(
      (value) => {
        outcome = value;
      },
      (error: unknown) => {
        outcome = error;
      },
    );

    await vi.advanceTimersByTimeAsync(500);
    expect(outcome).toBe("still waiting");
    await vi.advanceTimersByTimeAsync(501);
    expect(outcome).toMatchObject({ ok: false, reason: "login_error" });
  });

  it("同一个文档里报错先清掉又出现同一句（单页应用常见）：算这次的报错", async () => {
    const { session } = fakeSession(retrying([{ ...staleErrorPage, error_texts: [] }, staleErrorPage]));

    await expect(settle(runLogin(session, { ...credentials, password: "wrong" }))).resolves.toMatchObject({
      ok: false,
      reason: "login_error",
      attempts: 2,
    });
  });

  it("同一个文档、同一句报错、什么都没变：分不清，等满了按页面上的报错回，不在提交后立刻判失败", async () => {
    const { session } = fakeSession(retrying([staleErrorPage]));
    let outcome: unknown = "still waiting";
    void runLogin(session, { ...credentials, password: "wrong", timeout_ms: 1_000 }).then(
      (value) => {
        outcome = value;
      },
      (error: unknown) => {
        outcome = error;
      },
    );

    await vi.advanceTimersByTimeAsync(500);
    expect(outcome).toBe("still waiting");
    await vi.advanceTimersByTimeAsync(501);
    expect(outcome).toMatchObject({ ok: false, reason: "login_error" });
  });

  it("页面一直在的报错文案在提交之后多出一句：算这次的报错", async () => {
    const { session } = fakeSession({
      before: { error_texts: ["登录失败"] },
      after: [{ error_texts: ["登录失败"] }, { error_texts: ["登录失败", INVALID] }],
    });

    await expect(settle(runLogin(session, { ...credentials, password: "wrong" }))).resolves.toMatchObject({
      ok: false,
      reason: "login_error",
      attempts: 2,
    });
  });

  it("登录页与成功页的模板里都有一句命中报错正则的静态文案：不再被当成登录失败", async () => {
    const { session } = fakeSession({
      hasPassword: true,
      errorTexts: ["登录失败"],
      after: [{ ...staleErrorPage, error_texts: ["登录失败"] }, { ...successPage, error_texts: ["登录失败"] }],
    });

    await expect(settle(runLogin(session, credentials))).resolves.toMatchObject({
      ok: true,
      reason: "success",
      final_url: SUCCESS_URL,
    });
  });

  it("残留报错与模板静态文案同页并存：重试后残留那句消失、只剩静态文案，不算报错变了", async () => {
    const stalePlusStatic: Partial<Sample> = {
      url: LOGIN_URL,
      has_password: true,
      error_texts: [INVALID, "Incorrect"],
    };
    const staticOnly: Partial<Sample> = { ...stalePlusStatic, error_texts: ["Incorrect"] };
    const { session } = fakeSession({
      before: stalePlusStatic,
      after: [staticOnly, { ...successPage, error_texts: ["Incorrect"] }],
    });

    const result = await settle(runLogin(session, credentials));

    expect(result).toMatchObject({ ok: true, reason: "success", final_url: SUCCESS_URL, attempts: 2 });
  });

  it("残留报错与模板静态文案并存、提交后直接渲染出成功页：成功页那一句基线里也有，判成功", async () => {
    const { session } = fakeSession({
      before: { url: LOGIN_URL, has_password: true, error_texts: [INVALID, "Incorrect"] },
      after: [{ ...successPage, error_texts: ["Incorrect"] }],
    });

    const result = await settle(runLogin(session, credentials));

    expect(result).toMatchObject({ ok: true, reason: "success", final_url: SUCCESS_URL, attempts: 1 });
  });

  it("输入会清掉页面上的报错：提交后同一句再出现，算这次的报错", async () => {
    const { session } = fakeSession({
      // 两次 fill 都做完才读基线（actionsSoFar 为 2）：这时报错已经被输入清掉了
      before: ({ actionsSoFar }) => ({ has_password: true, error_texts: actionsSoFar === 2 ? [] : [INVALID] }),
      after: [staleErrorPage],
    });

    await expect(settle(runLogin(session, { ...credentials, password: "wrong" }))).resolves.toMatchObject({
      ok: false,
      reason: "login_error",
      attempts: 1,
    });
  });

  it("提交前读不到页面状态：以第一次采样为准，之后的判定照常", async () => {
    const unknownBaseline = fakeSession({ failBaseline: true, after: [staleErrorPage, successPage] });
    await expect(settle(runLogin(unknownBaseline.session, credentials))).resolves.toMatchObject({
      ok: true,
      reason: "success",
      attempts: 2,
    });

    const changedLater = fakeSession({
      failBaseline: true,
      after: [{ ...staleErrorPage, error_texts: [] }, staleErrorPage],
    });
    await expect(
      settle(runLogin(changedLater.session, { ...credentials, password: "wrong" })),
    ).resolves.toMatchObject({ ok: false, reason: "login_error", attempts: 2 });
  });

  it("error_selector 同理：提交前就命中的不算，换了文档还命中才算", async () => {
    const alwaysThere = { ...staleErrorPage, error_texts: [], error_selector: true };
    const withItAllAlong = { before: alwaysThere, after: [alwaysThere, { ...alwaysThere, time_origin: AFTER_LOGIN_DOC }] };
    const { session } = fakeSession(withItAllAlong);
    await expect(settle(runLogin(session, { ...credentials, password: "wrong", error_selector: "#error" }))).resolves.toMatchObject({
      ok: false,
      reason: "login_error",
      attempts: 2,
    });

    // 这个元素在成功页里也有：一直是它，不算报错，成功看 #welcome
    const succeeded = fakeSession({
      before: alwaysThere,
      after: [alwaysThere, { ...successPage, success: true, time_origin: AFTER_LOGIN_DOC }],
    });
    await expect(
      settle(runLogin(succeeded.session, { ...credentials, success_selector: "#welcome", error_selector: "#error" })),
    ).resolves.toMatchObject({ ok: true, reason: "success", attempts: 2 });

    const appeared = fakeSession({ after: [{ error_selector: true }] });
    await expect(
      settle(runLogin(appeared.session, { ...credentials, password: "wrong", error_selector: "#error" })),
    ).resolves.toMatchObject({ ok: false, reason: "login_error", attempts: 1 });
  });

  it("采样脚本真的在页面上跑：报错文案按出现顺序取全、去重，success_selector 只认可见元素，文档身份取 performance.timeOrigin", async () => {
    const { session, evaluate } = fakeSession({});
    const pending = runLogin(session, {
      ...credentials,
      success_selector: "#ok",
      error_selector: "#err",
      timeout_ms: 1_000,
    });
    await vi.advanceTimersByTimeAsync(1_001);
    await pending;
    const script = evaluate.mock.calls.find(([call]) => isSampleScript(call))![0] as string;
    const node = (hidden = false) => ({
      hidden,
      getBoundingClientRect: () => (hidden ? { width: 0, height: 0 } : { width: 100, height: 24 }),
    });
    const sample = (
      bodyText: string,
      options: { timeOrigin: number; found: string[]; hidden?: string[] } = { timeOrigin: 7.5, found: [] },
    ) =>
      vm.runInNewContext(script, {
        getComputedStyle: (el: { hidden?: boolean }) => ({
          display: el.hidden ? "none" : "block",
          visibility: "visible",
        }),
        document: {
          body: { innerText: bodyText },
          querySelector: (selector: string) =>
            options.found.includes(selector) ? node((options.hidden ?? []).includes(selector)) : null,
        },
        location: { href: "http://127.0.0.1/login" },
        performance: { timeOrigin: options.timeOrigin },
      }) as Sample;

    expect(sample("Welcome. Incorrect password? Invalid credentials. INVALID CREDENTIALS. 登录失败，请重试 登录失败")).toMatchObject({
      error_texts: ["Incorrect", "Invalid credentials", "INVALID CREDENTIALS", "登录失败"],
    });
    expect(sample("nothing wrong here")).toMatchObject({ error_texts: [] });
    expect(sample("x".repeat(3990) + " Wrong password")).toMatchObject({ error_texts: [] });
    expect(sample("Wrong password" + "x".repeat(3990))).toMatchObject({ error_texts: ["Wrong password"] });
    expect(sample("ok")).toMatchObject({
      url: "http://127.0.0.1/login",
      time_origin: 7.5,
      has_password: false,
      success: false,
      error_selector: false,
      text: "ok",
    });
    expect(sample("ok", { timeOrigin: 9.25, found: ["#ok", "#err", 'input[type="password"]'] })).toMatchObject({
      time_origin: 9.25,
      has_password: true,
      success: true,
      error_selector: true,
    });
    expect(sample("ok", { timeOrigin: 9.25, found: ["#ok"], hidden: ["#ok"] })).toMatchObject({
      success: false,
    });
  });
});
