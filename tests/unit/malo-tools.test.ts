import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { DemoError } from "../../src/shared/errors";
import { MALO_FEATURES, MALO_TOOLS, MALO_TOOL_NAMES } from "../../src/shared/malo-tools";
import type { MaloRunReport } from "../../src/shared/malo";
import {
  assertFailureResult,
  invokeMaloTool,
  type MaloToolSession,
} from "../../src/main/malo/tools";

function fakeSession(): MaloToolSession {
  return {
    navigate: vi.fn(async (url: string) => ({ url, title: "", body_text: "" })),
    observe: vi.fn(async () => ({ url: "", title: "", body_text: "" })),
    snapshot: vi.fn(async () => ({ url: "", title: "", text: "hello", links: [], truncated: {} })),
    extract: vi.fn(async () => ({
      selector: "#x",
      mode: "text",
      count: 1,
      matches: [],
      truncated: false,
    })),
    assertExpectations: vi.fn(async (input: { visible?: string }) => ({
      ok: true as const,
      passed: true as const,
      checks: input.visible
        ? [{ kind: "visible" as const, expected: true, actual: true, ok: true }]
        : [],
      url: "",
      title: "",
      waited_ms: 0,
    })),
    saveRunReport: vi.fn(async () => "/tmp/run.json"),
    act: vi.fn(async (action: { type: string }) => ({
      action: action.type,
      detail: "ok",
      observation: { url: "", title: "", body_text: "" },
    })),
    watch: vi.fn(async () => ({
      visible: true,
      focused: false,
      url: "",
      title: "",
      window: "shown",
    })),
    login: vi.fn(async () => ({
      mode: "password",
      ok: true,
      reason: "success",
      final_url: "",
      title: "",
      credentials_used: true,
      attempts: 1,
      observation: { url: "", title: "", body_text: "" },
    })),
    networkCapture: vi.fn(async (input: { url_prefixes?: string[] } = {}) => ({
      url_prefixes: input.url_prefixes ?? [],
      captured: 0,
    })),
    responses: vi.fn(async () => ({ responses: [], has_more: false })),
    eventsAfter: vi.fn(() => ({ events: [], next_after: 0, dropped: 0 })),
    close: vi.fn(async () => undefined),
  };
}

describe("malo-browser tool manifest", () => {
  it("publishes unique, object-shaped schemas for agent tools", () => {
    const names = MALO_TOOLS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    expect(MALO_TOOL_NAMES.has("snapshot")).toBe(true);
    expect(MALO_TOOL_NAMES.has("extract")).toBe(true);
    expect(MALO_TOOL_NAMES.has("history")).toBe(true);
    for (const tool of MALO_TOOLS) {
      expect(tool.input_schema.type).toBe("object");
      expect(typeof tool.input_schema.properties).toBe("object");
      expect(tool.description.length).toBeGreaterThan(10);
    }
  });

  it("declares upload_file with a selector and host file paths", () => {
    const tool = MALO_TOOLS.find((item) => item.name === "upload_file");
    expect(tool).toBeDefined();
    expect(tool!.input_schema.required).toEqual(["selector", "files"]);
    expect(tool!.input_schema.properties).toHaveProperty("files");
  });

  it("declares drag with four finite coordinates and bounded steps", () => {
    expect(MALO_TOOL_NAMES.has("drag")).toBe(true);
    const tool = MALO_TOOLS.find((item) => item.name === "drag");
    expect(tool).toBeDefined();
    expect(tool!.input_schema.required).toEqual(["from_x", "from_y", "to_x", "to_y"]);
    expect(tool!.input_schema.properties).toHaveProperty("steps");
  });

  it("declares extract with a rect mode for click/drag coordinates", () => {
    const tool = MALO_TOOLS.find((item) => item.name === "extract");
    expect(tool).toBeDefined();
    const mode = tool!.input_schema.properties.mode as { enum?: string[] };
    expect(mode.enum).toContain("rect");
  });

  it("keeps the extract max_chars manifest bound equal to the dispatch bound", async () => {
    const extract = MALO_TOOLS.find((item) => item.name === "extract");
    const maxChars = extract!.input_schema.properties.max_chars as {
      minimum: number;
      maximum: number;
      default: number;
    };
    const session = fakeSession();

    await invokeMaloTool("extract", { selector: "#x" }, session);
    expect(session.extract).toHaveBeenCalledWith(
      expect.objectContaining({ maxChars: maxChars.default }),
    );

    await invokeMaloTool("extract", { selector: "#x", max_chars: maxChars.maximum }, session);
    expect(session.extract).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxChars: maxChars.maximum }),
    );

    await expect(
      invokeMaloTool("extract", { selector: "#x", max_chars: maxChars.maximum + 1 }, session),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining(
        `max_chars 必须是 ${maxChars.minimum}-${maxChars.maximum} 的整数`,
      ),
    });
  });

  it("keeps the session tool count in plugin descriptions equal to MALO_TOOLS.length", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../.zcode-plugin/plugin.json", import.meta.url), "utf8"),
    ) as { description: string; description_i18n: Record<string, string> };
    const texts: [string, string][] = [
      ["description", manifest.description],
      ["description_i18n.en", manifest.description_i18n.en],
      ["description_i18n.zh-CN", manifest.description_i18n["zh-CN"]],
    ];
    for (const [label, text] of texts) {
      const match = /(\d+)\s*(?:个\s*)?session\s*(?:tools|工具)/.exec(text);
      expect(match, `${label} 缺少 session 工具数声明`).not.toBeNull();
      expect(Number(match![1]), label).toBe(MALO_TOOLS.length);
    }
  });

  it("keeps the .codex-plugin manifest aligned with .zcode-plugin and the Codex marketplace", () => {
    const read = <T,>(rel: string) =>
      JSON.parse(readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8")) as T;
    const zcode = read<{ name: string; version: string; description: string }>(".zcode-plugin/plugin.json");
    const codex = read<{
      name: string;
      version: string;
      description: string;
      skills: string;
      interface: {
        logo?: string;
        composerIcon?: string;
        defaultPrompt?: string[];
        capabilities?: string[];
      };
    }>(".codex-plugin/plugin.json");
    const codexMarket = read<{
      name: string;
      plugins: { name: string; source: { source: string; path: string } }[];
    }>(".agents/plugins/marketplace.json");
    expect(codex.name).toBe(zcode.name);
    expect(codex.version).toBe(zcode.version);
    expect(codex.description).toBe(zcode.description);
    expect(codex.skills).toBe("./skills/");
    expect(codex.interface.logo).toBe("./assets/malo-browser/icon.png");
    expect(codex.interface.composerIcon).toBe("./assets/malo-browser/icon.png");
    expect(codex.interface.defaultPrompt?.length).toBeGreaterThan(0);
    const match = /(\d+)\s*session\s*tools/.exec(codex.description);
    expect(match, ".codex-plugin description 缺少 session 工具数声明").not.toBeNull();
    expect(Number(match![1])).toBe(MALO_TOOLS.length);
    const entry = codexMarket.plugins.find((plugin) => plugin.name === zcode.name);
    expect(entry, ".agents/plugins/marketplace.json 缺少 malo-browser 条目").toBeDefined();
    expect(entry!.source).toEqual({ source: "local", path: "./" });
  });

  it("keeps the session tool count in package.json, marketplace.json and the docs equal to MALO_TOOLS.length", () => {
    const readText = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
    const marketplace = JSON.parse(readText("marketplace.json")) as {
      plugins: { description: string; description_i18n: Record<string, string> }[];
    };
    const entry = marketplace.plugins.find((plugin) => plugin.name === "malo-browser")!;
    const texts: [string, string][] = [
      ["package.json description", (JSON.parse(readText("package.json")) as { description: string }).description],
      ["marketplace.json description", entry.description],
      ["marketplace.json description_i18n.en", entry.description_i18n.en],
      ['marketplace.json description_i18n.zh-CN', entry.description_i18n["zh-CN"]],
      ["docs/malo-browser.md", readText("docs/malo-browser.md")],
      ["docs/malo-tools.md", readText("docs/malo-tools.md")],
    ];
    for (const [label, text] of texts) {
      const counts = [...text.matchAll(/(\d+)\s*(?:个\s*)?session\s*(?:tools|工具)/g)].map((match) => Number(match[1]));
      expect(counts.length, `${label} 缺少 session 工具数声明`).toBeGreaterThan(0);
      for (const value of counts) expect(value, label).toBe(MALO_TOOLS.length);
    }
  });

  it("routes tool calls to page operations", async () => {
    const session = fakeSession();
    await invokeMaloTool("navigate", { url: "https://example.com", settle_ms: 100 }, session);
    expect(session.navigate).toHaveBeenCalledWith("https://example.com", 30_000, 100);

    await invokeMaloTool("snapshot", { max_chars: 100, max_items: 5 }, session);
    expect(session.snapshot).toHaveBeenCalledWith({
      max_chars: 100,
      max_items: 5,
      max_total_chars: undefined,
      sections: undefined,
      frame_depth: undefined,
      max_frames: undefined,
    });

    await invokeMaloTool("observe", { mode: "screenshot", clip_selector: "#player" }, session);
    expect(session.observe).toHaveBeenCalledWith("screenshot", 2_000, "#player");

    await invokeMaloTool("observe", { mode: "light" }, session);
    expect(session.observe).toHaveBeenLastCalledWith("light", 2_000, undefined);

    await invokeMaloTool(
      "assert",
      { visible: "#done", text: "Saved", url: "/done", timeout_ms: 300 },
      session,
    );
    expect(session.assertExpectations).toHaveBeenCalledWith({
      visible: "#done",
      hidden: undefined,
      text: "Saved",
      selector: undefined,
      value: undefined,
      url: "/done",
      count: undefined,
      timeout_ms: 300,
    });

    await invokeMaloTool("click", { selector: "#go" }, session);
    expect(session.act).toHaveBeenCalledWith({ selector: "#go", type: "click" });

    await invokeMaloTool("click", { text: "编辑作品", nth: 2 }, session);
    expect(session.act).toHaveBeenCalledWith({ text: "编辑作品", nth: 2, type: "click" });

    await invokeMaloTool("fill", { selector: "#title", text: "hi", verify: false }, session);
    expect(session.act).toHaveBeenCalledWith({ selector: "#title", text: "hi", verify: false, type: "fill" });

    await invokeMaloTool("drag", { from_x: 1, from_y: 2, to_x: 3, to_y: 4, steps: 5 }, session);
    expect(session.act).toHaveBeenCalledWith({
      from_x: 1,
      from_y: 2,
      to_x: 3,
      to_y: 4,
      steps: 5,
      type: "drag",
    });

    await invokeMaloTool("extract", { selector: "#knob", mode: "rect", all: false }, session);
    expect(session.extract).toHaveBeenCalledWith(
      expect.objectContaining({ selector: "#knob", mode: "rect", all: false }),
    );

    await invokeMaloTool(
      "upload_file",
      { selector: "input[type=file]", files: ["/tmp/report.xlsx"] },
      session,
    );
    expect(session.act).toHaveBeenCalledWith({
      selector: "input[type=file]",
      files: ["/tmp/report.xlsx"],
      type: "upload_file",
    });

    await invokeMaloTool("close", {}, session);
    expect(session.close).toHaveBeenCalledOnce();

    await invokeMaloTool(
      "login",
      { mode: "password", username: "demo", password: "secret" },
      session,
    );
    expect(session.login).toHaveBeenCalledWith({
      mode: "password",
      username: "demo",
      password: "secret",
      username_selector: undefined,
      password_selector: undefined,
      submit_selector: undefined,
      success_url_contains: undefined,
      success_selector: undefined,
      error_selector: undefined,
      timeout_ms: 30_000,
    });

    await invokeMaloTool("watch", { show: true, focus: false }, session);
    expect(session.watch).toHaveBeenCalledWith({
      show: true,
      focus: false,
      width: undefined,
      height: undefined,
    });
  });

  it("keeps login a password-only tool: watch mode is refused with a pointer to the watch tool", async () => {
    const session = fakeSession();
    await invokeMaloTool("login", { username: "demo", password: "secret", timeout_ms: 45_000 }, session);
    expect(session.login).toHaveBeenCalledWith(expect.objectContaining({ mode: "auto", timeout_ms: 45_000 }));

    // watch 模式与其遗留参数：点名指向 watch 工具，而不是含糊的「未知模式」
    await expect(
      invokeMaloTool("login", { mode: "watch", timeout_ms: 180_000 }, session),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining("login 不再有 watch 模式"),
    });
    await expect(
      invokeMaloTool("login", { username: "demo", password: "secret", keep_visible: true }, session),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining("watch 工具"),
    });
    for (const mode of ["qr", ""]) {
      await expect(invokeMaloTool("login", { mode, username: "demo", password: "secret" }, session)).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
        message: expect.stringContaining("mode 只能是 auto / password"),
      });
    }
    expect(session.login).toHaveBeenCalledOnce();
  });

  it("keeps login's timeout_ms bound equal to the manifest: the maximum passes, one above is rejected", async () => {
    const bound = MALO_TOOLS.find((tool) => tool.name === "login")!.input_schema.properties.timeout_ms as {
      minimum: number;
      maximum: number;
    };
    const session = fakeSession();

    await invokeMaloTool("login", { username: "demo", password: "secret", timeout_ms: bound.maximum }, session);
    expect(session.login).toHaveBeenLastCalledWith(expect.objectContaining({ timeout_ms: bound.maximum }));
    for (const timeout_ms of [bound.maximum + 1, bound.minimum - 1]) {
      await expect(
        invokeMaloTool("login", { username: "demo", password: "secret", timeout_ms }, session),
      ).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
        message: expect.stringContaining(`timeout_ms 必须是 ${bound.minimum}-${bound.maximum} 的整数`),
      });
    }
    expect(session.login).toHaveBeenCalledOnce();
  });

  it("manifest has no human-handoff surface but keeps watch as a plain display tool", () => {
    expect(MALO_TOOL_NAMES.has("watch")).toBe(true);
    const watch = MALO_TOOLS.find((tool) => tool.name === "watch")!;
    expect(Object.keys(watch.input_schema.properties).sort()).toEqual(["focus", "height", "show", "width"]);
    expect(MALO_TOOLS.find((tool) => tool.name === "wait_for")!.input_schema.properties).not.toHaveProperty("human");
    const login = MALO_TOOLS.find((tool) => tool.name === "login")!.input_schema;
    expect(login.properties.mode).toEqual({ type: "string", enum: ["auto", "password"], default: "auto" });
    expect(login.properties).not.toHaveProperty("focus");
    expect(login.properties).not.toHaveProperty("keep_visible");
  });

  it("keeps watch and login out of run_steps", async () => {
    for (const [type, needle] of [
      ["watch", "不能在 run_steps 内调用：watch"],
      ["login", "不能在 run_steps 内调用：login"],
    ] as const) {
      await expect(invokeMaloTool("run_steps", { steps: [{ type }] }, fakeSession())).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
        message: expect.stringContaining(needle),
      });
    }
  });

  it("fails loud for bad arguments and unknown tools", async () => {
    await expect(invokeMaloTool("navigate", {}, fakeSession())).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
    });
    // 负控：clip_selector 给了但为空串，不能静默退化成整屏截图
    await expect(
      invokeMaloTool("observe", { mode: "screenshot", clip_selector: "  " }, fakeSession()),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST" });
    // 负控：extract 的 mode 不在枚举内要点名拒绝
    await expect(
      invokeMaloTool("extract", { selector: "#a", mode: "bogus" }, fakeSession()),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST" });
    await expect(invokeMaloTool("assert", {}, fakeSession())).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
    });
    await expect(invokeMaloTool("assert", { value: "x" }, fakeSession())).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
    });
    await expect(invokeMaloTool("teleport", {}, fakeSession())).rejects.toBeInstanceOf(DemoError);
    // 强制 additionalProperties: false —— 拼错字段名不再静默吞掉
    await expect(
      invokeMaloTool("navigate", { url: "https://example.com", timeoutMs: 5000 }, fakeSession()),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining("未知参数：timeoutMs"),
    });
    await expect(
      invokeMaloTool("click", { selector: "#go", bogus: 1 }, fakeSession()),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining("未知参数：bogus"),
    });
    await expect(
      invokeMaloTool("wait_for", { human: true }, fakeSession()),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining("selector 或 text"),
    });
    // 非布尔参数拒绝（不再把 "false" 静默当成 true）
    await expect(
      invokeMaloTool("extract", { selector: "#x", all: "false" }, fakeSession()),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST", message: expect.stringContaining("all 必须是布尔值") });
    await expect(
      invokeMaloTool("watch", { show: "false" }, fakeSession()),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST", message: expect.stringContaining("show 必须是布尔值") });
    await expect(
      invokeMaloTool("run_steps", { steps: [{ type: "click", selector: "#a" }], stop_on_failure: "false" }, fakeSession()),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST", message: expect.stringContaining("stop_on_failure 必须是布尔值") });
    await expect(
      invokeMaloTool("close", { force: true }, fakeSession()),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST", message: expect.stringContaining("未知参数：force") });
    await expect(
      invokeMaloTool("press", { key: "Enter", frame: 0 }, fakeSession()),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST", message: expect.stringContaining("不接受 frame") });
    expect(MALO_TOOLS.length).toBeGreaterThanOrEqual(16);
  });

  it("extract attributes 逐项校验：非字符串/空串条目 400 点名，不再静默丢弃", async () => {
    const session = fakeSession();
    await expect(
      invokeMaloTool(
        "extract",
        { selector: "#x", mode: "attributes", attributes: ["href", 42] },
        session,
      ),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining(`非法项: 42`),
    });
    await expect(
      invokeMaloTool(
        "extract",
        { selector: "#x", mode: "attributes", attributes: ["href", ""] },
        session,
      ),
    ).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining(`非法项: ""`),
    });
    await expect(
      invokeMaloTool("extract", { selector: "#x", mode: "attributes", attributes: "href" }, session),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST" });
    expect(session.extract).not.toHaveBeenCalled();

    await invokeMaloTool(
      "extract",
      { selector: "#x", mode: "attributes", attributes: ["href", "data-id"] },
      session,
    );
    expect(session.extract).toHaveBeenCalledWith(
      expect.objectContaining({ attributes: ["href", "data-id"] }),
    );
  });

  it("publishes network capture schemas with typed prefixes and a bounded window", () => {
    const captureTool = MALO_TOOLS.find((tool) => tool.name === "network_capture");
    expect(captureTool).toBeDefined();
    const prefixes = captureTool!.input_schema.properties.url_prefixes as {
      type: string;
      items: { type: string };
    };
    expect(prefixes.type).toBe("array");
    expect(prefixes.items.type).toBe("string");
    expect(captureTool!.input_schema.additionalProperties).toBe(false);

    const responsesTool = MALO_TOOLS.find((tool) => tool.name === "responses");
    expect(responsesTool).toBeDefined();
    expect(responsesTool!.input_schema.properties.limit).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 200,
      default: 50,
    });
    expect(responsesTool!.input_schema.properties.after).toMatchObject({
      type: "integer",
      minimum: 0,
      default: 0,
    });
    expect(responsesTool!.input_schema.additionalProperties).toBe(false);
  });

  it("dispatches subscriptions and response windows to the session", async () => {
    const session = fakeSession();
    await invokeMaloTool(
      "network_capture",
      { url_prefixes: ["https://api.example.com/v1/"] },
      session,
    );
    expect(session.networkCapture).toHaveBeenCalledWith({
      url_prefixes: ["https://api.example.com/v1/"],
    });

    await invokeMaloTool("network_capture", {}, session);
    expect(session.networkCapture).toHaveBeenLastCalledWith({ url_prefixes: undefined });

    await invokeMaloTool(
      "responses",
      { url_prefix: "https://api.example.com/v1/", after: 7, limit: 10 },
      session,
    );
    expect(session.responses).toHaveBeenCalledWith({
      url_prefix: "https://api.example.com/v1/",
      after: 7,
      limit: 10,
    });

    await invokeMaloTool("responses", {}, session);
    expect(session.responses).toHaveBeenLastCalledWith({
      url_prefix: undefined,
      after: 0,
      limit: 50,
    });

    for (const args of [
      { url_prefixes: "https://api.example.com/" },
      { url_prefixes: [42] },
      { url_prefixes: [""] },
    ]) {
      await expect(invokeMaloTool("network_capture", args, session)).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
      });
    }
    await expect(
      invokeMaloTool("responses", { limit: 201 }, session),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST" });
    await expect(
      invokeMaloTool("responses", { after: -1 }, session),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST" });
  });

  it("propagates a capture subsystem failure instead of returning an empty list", async () => {
    const session = fakeSession();
    session.responses = vi.fn(async () => {
      throw new DemoError("E_CAPTURE_UNAVAILABLE", "Network.enable 失败：quota exceeded");
    });
    await expect(invokeMaloTool("responses", {}, session)).rejects.toMatchObject({ code: "E_CAPTURE_UNAVAILABLE" });
  });

  it("runs a step list in order and returns a bound report", async () => {
    const session = fakeSession();
    const { result } = await invokeMaloTool(
      "run_steps",
      {
        steps: [
          { type: "navigate", url: "https://example.com" },
          { type: "click", selector: "#go" },
          { type: "assert", visible: "#done" },
        ],
      },
      session,
    );

    expect(session.navigate).toHaveBeenCalledOnce();
    expect(session.act).toHaveBeenCalledOnce();
    expect(session.assertExpectations).toHaveBeenCalledOnce();
    expect(session.saveRunReport).toHaveBeenCalledOnce();
    const report = result as MaloRunReport;
    expect(report.ok).toBe(true);
    expect(report.failed_step).toBeNull();
    expect(report.steps.map((step) => step.type)).toEqual(["navigate", "click", "assert"]);
    expect(report.report_path).toBe("/tmp/run.json");
  });

  it("stops at the first failure by default", async () => {
    const session = fakeSession();
    session.act = vi.fn(async () => {
      throw new DemoError("E_SELECTOR_NOT_FOUND", "no #missing");
    });
    const { result } = await invokeMaloTool(
      "run_steps",
      {
        steps: [
          { type: "navigate", url: "https://example.com" },
          { type: "click", selector: "#missing" },
          { type: "click", selector: "#never" },
        ],
      },
      session,
    );
    const report = result as MaloRunReport;
    expect(report.ok).toBe(false);
    expect(report.failed_step).toBe(1);
    expect(report.steps).toHaveLength(2);
    expect(report.steps[1].error?.code).toBe("E_SELECTOR_NOT_FOUND");
    expect(session.act).toHaveBeenCalledOnce();
  });

  it("rejects nested or session-control steps", async () => {
    const session = fakeSession();
    for (const type of ["run_steps", "close", "watch", "login", "profiles", "network_capture", "responses"]) {
      await expect(invokeMaloTool("run_steps", { steps: [{ type }] }, session)).rejects.toMatchObject({ code: "E_BAD_REQUEST" });
    }
    await expect(invokeMaloTool("run_steps", { steps: [] }, session)).rejects.toMatchObject({ code: "E_BAD_REQUEST" });
    await expect(invokeMaloTool("run_steps", { steps: [{ type: "teleport" }] }, session)).rejects.toMatchObject({ code: "E_BAD_REQUEST" });
  });
});

describe("assert verdicts", () => {
  const failedChecks = [
    { kind: "visible" as const, expected: true, actual: false, ok: false },
    { kind: "text" as const, expected: "Saved", actual: false, ok: false },
  ];

  function assertionError(): DemoError {
    return new DemoError("E_ASSERTION_FAILED", "断言失败：visible expected true, got false", {
      url: "https://example.com/done",
      selector: "#done",
      screenshotPath: "/tmp/artifacts/failure-1.png",
      details: { checks: failedChecks, waited_ms: 5001 },
    });
  }

  it("turns E_ASSERTION_FAILED into an ok:false verdict with checks and screenshot", () => {
    const verdict = assertFailureResult(assertionError());
    expect(verdict).toMatchObject({
      ok: false,
      passed: false,
      url: "https://example.com/done",
      waited_ms: 5001,
      screenshot: "/tmp/artifacts/failure-1.png",
      checks: failedChecks,
      error: { code: "E_ASSERTION_FAILED" },
    });
    expect(verdict?.error.details).toMatchObject({
      checks: failedChecks,
      waited_ms: 5001,
      screenshotPath: "/tmp/artifacts/failure-1.png",
    });
  });

  it("leaves non-assert errors on their transport status", () => {
    expect(assertFailureResult(new DemoError("E_BAD_REQUEST", "assert 至少需要一个断言条件"))).toBeNull();
    expect(assertFailureResult(new Error("boom"))).toBeNull();
    expect(assertFailureResult(null)).toBeNull();
  });

  it("keeps a nested assert failure a failed run_steps step", async () => {
    const session = fakeSession();
    session.assertExpectations = vi.fn(async () => {
      throw assertionError();
    });
    const { result } = await invokeMaloTool(
      "run_steps",
      { steps: [{ type: "assert", visible: "#done" }] },
      session,
    );
    const report = result as MaloRunReport;
    expect(report.ok).toBe(false);
    expect(report.failed_step).toBe(0);
    expect(report.steps[0].error?.code).toBe("E_ASSERTION_FAILED");
    expect(report.steps[0].error?.details?.checks as unknown[]).toHaveLength(2);
  });
});

describe("feature handshake", () => {
  it("derives the capability list from the observe schema", () => {
    const observe = MALO_TOOLS.find((tool) => tool.name === "observe");
    expect(observe).toBeDefined();
    const supportsClip = "clip_selector" in observe!.input_schema.properties;
    // 能力清单必须和 schema 一致：这是客户端启动前判断能否只截元素的外交口径
    expect(MALO_FEATURES.includes("observe.screenshot_clip")).toBe(supportsClip);
  });
});

describe("malo-browser tool dispatch additions", () => {
  it("passes snapshot sections through and refuses unknown ones", async () => {
    const session = fakeSession();

    await invokeMaloTool("snapshot", { sections: ["widgets", "links"] }, session);
    expect(session.snapshot).toHaveBeenCalledWith({
      max_chars: 8_000,
      max_items: 120,
      max_total_chars: undefined,
      sections: ["widgets", "links"],
      frame_depth: undefined,
      max_frames: undefined,
    });

    for (const sections of [[], "links", ["links", "iframes"], [42]]) {
      await expect(invokeMaloTool("snapshot", { sections }, session)).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
        message: expect.stringContaining("sections"),
      });
    }
  });

  it("routes type and aimed scroll through the action path with their arguments intact", async () => {
    const session = fakeSession();

    await invokeMaloTool("type", { text: "你好", delay_ms: 5 }, session);
    await invokeMaloTool("scroll", { dy: 300, x: 400, y: 500 }, session);

    expect(session.act).toHaveBeenNthCalledWith(1, { type: "type", text: "你好", delay_ms: 5 });
    expect(session.act).toHaveBeenNthCalledWith(2, { type: "scroll", dy: 300, x: 400, y: 500 });
  });

  it("returns the event page with its cursor and drop count", async () => {
    const session = fakeSession();
    session.eventsAfter = vi.fn(() => ({ events: [{ seq: 9 }], next_after: 9, dropped: 3 }));

    await expect(invokeMaloTool("events", { after: 5 }, session)).resolves.toEqual({
      tool: "events",
      result: { events: [{ seq: 9 }], next_after: 9, dropped: 3 },
    });
    expect(session.eventsAfter).toHaveBeenCalledWith(5, 100);
  });

  it("declares type, the modifier bitmask and the snapshot sections in the manifest", () => {
    const type = MALO_TOOLS.find((tool) => tool.name === "type")!;
    expect(type.input_schema.required).toEqual(["text"]);
    const press = MALO_TOOLS.find((tool) => tool.name === "press")!;
    expect(String((press.input_schema.properties.modifiers as { description?: string }).description)).toContain("Alt=1");
    const snapshot = MALO_TOOLS.find((tool) => tool.name === "snapshot")!;
    expect(snapshot.input_schema.properties.sections).toBeDefined();
    expect(snapshot.input_schema.properties.max_total_chars).toMatchObject({
      type: "integer",
      minimum: 1000,
      maximum: 200000,
      default: 32000,
    });
    expect(MALO_TOOLS).toHaveLength(27);
  });

  it("supports observe: false on actions and observe_steps: false on run_steps", async () => {
    const session = fakeSession();
    session.act = vi.fn(async (action: { type: string; observe?: boolean }) => ({
      action: action.type as never,
      detail: "ok",
      observation: action.observe === false ? null : { url: "https://example.com", title: "T", body_text: "" } as never,
    }));

    const skipped = await invokeMaloTool("click", { selector: "#go", observe: false }, session);
    expect(session.act).toHaveBeenCalledWith({ type: "click", selector: "#go", observe: false });
    expect((skipped.result as { observation: unknown }).observation).toBeNull();
    await expect(invokeMaloTool("click", { selector: "#go", observe: "false" }, session)).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining("observe 必须是布尔值"),
    });
    const { result } = await invokeMaloTool(
      "run_steps",
      {
        observe_steps: false,
        steps: [
          { type: "click", selector: "#a" },
          { type: "press", key: "Tab", observe: true },
          { type: "click", selector: "#b" },
        ],
      },
      session,
    );
    const report = result as MaloRunReport;
    expect(report.ok).toBe(true);
    expect(report.steps.map((s) => (s.result as { observation: unknown }).observation)).toEqual([
      null,
      { url: "https://example.com", title: "T", body_text: "" },
      { url: "https://example.com", title: "T", body_text: "" },
    ]);
  });

  it("validates snapshot max_total_chars bounds", async () => {
    const session = fakeSession();
    await invokeMaloTool("snapshot", { max_total_chars: 16_000 }, session);
    expect(session.snapshot).toHaveBeenCalledWith(expect.objectContaining({ max_total_chars: 16_000 }));
    for (const bad of [999, 200_001, 1500.5]) {
      await expect(invokeMaloTool("snapshot", { max_total_chars: bad }, session)).rejects.toMatchObject({
        code: "E_BAD_REQUEST",
        message: expect.stringContaining("max_total_chars"),
      });
    }
  });
});
