import { afterEach, describe, expect, it, vi } from "vitest";
import { extractElements } from "../../src/main/malo/extract";
import { snapshotPage } from "../../src/main/malo/snapshot";
import type { SessionInternals } from "../../src/main/malo/session-internals";

const SECRET = "hunter2-redaction";

interface FakeElement {
  nodeType: number;
  tagName: string;
  id: string;
  parentElement: null;
  children: FakeElement[];
  disabled: boolean;
  innerText: string;
  textContent: string;
  value: string;
  attrs: Record<string, string>;
  readonly type: string;
  readonly attributes: { name: string; value: string }[];
  readonly outerHTML: string;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  getBoundingClientRect(): { x: number; y: number; left: number; top: number; width: number; height: number };
  closest(): null;
  querySelectorAll(selector: string): FakeElement[];
}

const VOID_TAGS = new Set(["input", "br", "img", "hr", "meta", "link"]);

const escapeAttribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

function serialize(node: FakeElement): string {
  const tag = node.tagName.toLowerCase();
  const attrs = Object.entries(node.attrs).map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`).join("");
  if (VOID_TAGS.has(tag)) return `<${tag}${attrs}>`;
  return `<${tag}${attrs}>${node.textContent}${node.children.map(serialize).join("")}</${tag}>`;
}

const descendants = (node: FakeElement): FakeElement[] =>
  node.children.flatMap((child) => [child, ...descendants(child)]);

function element(tag: string, attrs: Record<string, string> = {}, props: Partial<FakeElement> = {}): FakeElement {
  const lowered: Record<string, string> = {};
  for (const [name, value] of Object.entries(attrs)) lowered[name.toLowerCase()] = value;
  const node: FakeElement = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: "",
    parentElement: null,
    children: [],
    disabled: false,
    innerText: "",
    textContent: "",
    value: "",
    attrs: lowered,
    get type() {
      return (lowered.type ?? "text").toLowerCase();
    },
    get attributes() {
      return Object.entries(lowered).map(([name, value]) => ({ name, value }));
    },
    get outerHTML() {
      return serialize(node);
    },
    getAttribute: (name) => {
      const key = name.toLowerCase();
      return key in lowered ? lowered[key] : null;
    },
    hasAttribute: (name) => name.toLowerCase() in lowered,
    setAttribute: (name, value) => {
      lowered[name.toLowerCase()] = String(value);
    },
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 200, height: 30 }),
    closest: () => null,
    querySelectorAll: (selector) => descendants(node).filter((item) => item.tagName === selector.toUpperCase()),
    ...props,
  };
  return node;
}

/** 惰性文档的 importNode：深拷贝一份与页面无关的节点。 */
function importElement(node: FakeElement): FakeElement {
  const copy = element(node.tagName.toLowerCase(), { ...node.attrs }, {
    id: node.id,
    innerText: node.innerText,
    textContent: node.textContent,
    value: node.value,
    disabled: node.disabled,
  });
  copy.children = node.children.map(importElement);
  return copy;
}

/** 受控组件的密码框：值被写回了 value 属性。 */
const controlledPassword = () => element("input", { name: "password", type: "password", value: SECRET });
const passwordInput = () => element("input", { name: "password", type: "password" }, { value: SECRET });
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
function installPage(
  extraSelectors: Record<string, () => FakeElement[]> = {},
  importNode: (node: FakeElement, deep: boolean) => FakeElement = importElement,
) {
  const body = element("body");
  const bySelector = { ...BY_SELECTOR, ...extraSelectors };
  vi.stubGlobal("document", {
    body,
    title: "Sign in",
    readyState: "complete",
    documentElement: { scrollHeight: 800 },
    querySelector: (selector: string) => bySelector[selector]?.()[0] ?? null,
    querySelectorAll: (selector: string) => bySelector[selector]?.() ?? [],
    implementation: { createHTMLDocument: () => ({ importNode }) },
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

  it("extract：html 模式把密码框自己的 value 换成 [redacted]，其余属性原样", async () => {
    installPage({
      "#password": () => [
        element("input", {
          id: "password",
          name: "password",
          type: "password",
          autocomplete: "current-password",
          value: SECRET,
        }),
      ],
    });

    const result = await extractElements(session(), { selector: "#password", mode: "html" });

    expect(result.matches[0].html).toBe(
      '<input id="password" name="password" type="password" autocomplete="current-password" value="[redacted]">',
    );
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("extract：html 模式选到容器时，里面的密码框同样脱敏，普通输入框的 value 不动", async () => {
    installPage({
      "#login": () => [
        element("form", { id: "login" }, {
          children: [
            element("label", {}, { textContent: "Password", children: [controlledPassword()] }),
            element("input", { name: "username", value: "demo" }, { value: "demo" }),
          ],
        }),
      ],
    });

    const result = await extractElements(session(), { selector: "#login", mode: "html" });

    expect(result.matches[0].html).toBe(
      '<form id="login"><label>Password<input name="password" type="password" value="[redacted]"></label>' +
        '<input name="username" value="demo"></form>',
    );
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("extract：html 模式认大写的 TYPE=password", async () => {
    installPage({ "#password": () => [element("input", { type: "PASSWORD", value: SECRET })] });

    const result = await extractElements(session(), { selector: "#password", mode: "html" });

    expect(result.matches[0].html).toBe('<input type="PASSWORD" value="[redacted]">');
  });

  it("extract：html 模式对没有 value 属性的密码框不凭空加属性", async () => {
    installPage({ "#password": () => [passwordInput()] });

    const result = await extractElements(session(), { selector: "#password", mode: "html" });

    expect(result.matches[0].html).toBe('<input name="password" type="password">');
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("extract：html 模式改的是副本，页面上的真节点原样不动", async () => {
    const password = controlledPassword();
    const form = element("form", { id: "login" }, { children: [password] });
    installPage({ "#login": () => [form] });

    await extractElements(session(), { selector: "#login", mode: "html" });

    expect(password.getAttribute("value")).toBe(SECRET);
    expect(form.outerHTML).toContain(`value="${SECRET}"`);
  });

  it("extract：html 模式的副本导入惰性文档，不走会执行页面自定义元素构造函数的同文档 cloneNode", async () => {
    const password = controlledPassword();
    const cloneNode = vi.fn();
    (password as { cloneNode?: unknown }).cloneNode = cloneNode;
    const importNode = vi.fn((node: FakeElement) => importElement(node));
    installPage({ "#password": () => [password] }, importNode);

    const result = await extractElements(session(), { selector: "#password", mode: "html" });

    expect(cloneNode).not.toHaveBeenCalled();
    expect(importNode).toHaveBeenCalledWith(password, true);
    expect(result.matches[0].html).toBe('<input name="password" type="password" value="[redacted]">');
  });

  it.each([["value"], ["Value"], ["VALUE"], ["type", "value"], undefined])(
    "extract：attributes 模式点名 %j 时拿不到密码框的值，其他属性照常",
    async (attributes) => {
      installPage({ "#password": () => [controlledPassword()] });

      const result = await extractElements(
        session(),
        attributes === undefined
          ? { selector: "#password", mode: "attributes" }
          : { selector: "#password", mode: "attributes", attributes },
      );

      expect(JSON.stringify(result)).not.toContain(SECRET);
      expect(result.matches[0].attributes).toEqual(
        attributes === undefined
          ? { name: "password", type: "password", value: "[redacted]" }
          : Object.fromEntries(attributes.map((name) => [name, name.toLowerCase() === "value" ? "[redacted]" : "password"])),
      );
    },
  );

  it("extract：只有原生 input[type=password] 算密码框，自定义元素上的同名属性照常返回", async () => {
    installPage({ "#field": () => [element("my-field", { type: "password", value: "custom-value" })] });

    const html = await extractElements(session(), { selector: "#field", mode: "html" });
    const attributes = await extractElements(session(), { selector: "#field", mode: "attributes" });

    expect(html.matches[0].html).toBe('<my-field type="password" value="custom-value"></my-field>');
    expect(attributes.matches[0].attributes).toEqual({ type: "password", value: "custom-value" });
  });

  it("extract：attributes 模式对普通输入框照常返回 value", async () => {
    installPage({ "#username": () => [element("input", { name: "username", value: "demo" })] });

    const result = await extractElements(session(), { selector: "#username", mode: "attributes" });

    expect(result.matches[0].attributes).toEqual({ name: "username", value: "demo" });
  });
});
