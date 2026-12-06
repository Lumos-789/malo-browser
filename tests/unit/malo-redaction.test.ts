import { afterEach, describe, expect, it, vi } from "vitest";
import { extractElements } from "../../src/main/malo/extract";
import { snapshotPage } from "../../src/main/malo/snapshot";
import type { SessionInternals } from "../../src/main/malo/session-internals";

const SECRET = "hunter2-redaction";

type FakeElement = ReturnType<typeof element>;

function element(tag: string, attrs: Record<string, string> = {}, props: Record<string, unknown> = {}) {
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: "",
    parentElement: null,
    children: [] as unknown[],
    disabled: false,
    innerText: "",
    textContent: "",
    value: "",
    getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 200, height: 30 }),
    closest: () => null,
    ...props,
  };
}

const passwordInput = () =>
  element("input", { name: "password", type: "password" }, { type: "password", value: SECRET });
const textInput = () => element("input", { name: "username" }, { type: "text", value: "demo" });

/** 页面脚本按选择器原样调用 querySelectorAll：只对用到的几个选择器给出元素，其余一律视为没有。 */
const BY_SELECTOR: Record<string, () => FakeElement[]> = {
  input: () => [passwordInput(), textInput()],
  'input:not([type="hidden"]),textarea': () => [passwordInput(), textInput()],
  'a[href],button,input,select,textarea,[role="button"],[tabindex]:not([tabindex="-1"])': () => [
    passwordInput(),
    textInput(),
  ],
};

// snapshot / extract 的页面脚本在页面里执行，只认全局的 document、getComputedStyle 等；
// 这里给出一副只够它们用到的全局对象，让脚本真的跑起来，而不是只比对脚本文本。
function installPage() {
  const body = element("body");
  vi.stubGlobal("document", {
    body,
    title: "Sign in",
    readyState: "complete",
    documentElement: { scrollHeight: 800 },
    querySelector: (selector: string) => BY_SELECTOR[selector]?.()[0] ?? null,
    querySelectorAll: (selector: string) => BY_SELECTOR[selector]?.() ?? [],
  });
  vi.stubGlobal("getComputedStyle", () => ({ display: "block", visibility: "visible" }));
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.stubGlobal("location", { href: "https://example.com/login" });
  vi.stubGlobal("innerWidth", 1280);
  vi.stubGlobal("innerHeight", 800);
  vi.stubGlobal("devicePixelRatio", 1);
  vi.stubGlobal("scrollX", 0);
  vi.stubGlobal("scrollY", 0);
}

function session(): SessionInternals {
  return {
    assertOpen: vi.fn(),
    touch: vi.fn(),
    record: vi.fn(),
    driver: {
      evaluate: vi.fn(async (script: string) => new Function(`return ${script}`)()),
    },
    stage: { view: { webContents: { mainFrame: { frames: [] } } } },
  } as unknown as SessionInternals;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("密码框不回显", () => {
  it("snapshot：密码框 value 为空并标记 sensitive，其他输入框的值照常返回", async () => {
    installPage();

    const snapshot = await snapshotPage(session(), {});

    expect(snapshot.inputs).toEqual([
      expect.objectContaining({ type: "password", selector: 'input[name="password"]', value: "", sensitive: true }),
      expect.objectContaining({ selector: 'input[name="username"]', value: "demo", sensitive: false }),
    ]);
    expect(JSON.stringify(snapshot)).not.toContain(SECRET);
  });

  it("snapshot：按文本列出元素的分区里，密码框显示为 [redacted]", async () => {
    installPage();

    const snapshot = await snapshotPage(session(), { sections: ["interactive"] });

    expect(snapshot.interactive.map((item) => [item.selector, item.text])).toEqual([
      ['input[name="password"]', "[redacted]"],
      ['input[name="username"]', "demo"],
    ]);
    expect(JSON.stringify(snapshot)).not.toContain(SECRET);
  });

  it("extract：text 模式对密码框返回 [redacted]", async () => {
    installPage();

    const result = await extractElements(session(), { selector: "input", mode: "text" });

    expect(result.matches.map((match) => [match.selector, match.text])).toEqual([
      ['input[name="password"]', "[redacted]"],
      ['input[name="username"]', "demo"],
    ]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});
