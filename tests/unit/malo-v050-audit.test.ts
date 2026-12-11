import vm from "node:vm";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadAccountProfile } from "../../src/main/auth/accounts";
import { findLoginFields, scrubPasswordFromUrl, urlCarriesPassword } from "../../src/main/malo/login-flow";
import { settleNavigation } from "../../src/main/malo/navigation";
import { enforceSnapshotBudget } from "../../src/main/malo/snapshot";
import { invokeMaloTool, type MaloToolSession } from "../../src/main/malo/tools";
import type { MaloRunReport, MaloSnapshot } from "../../src/shared/malo";
import type { SessionInternals } from "../../src/main/malo/session-internals";

describe("0.5.0 audit regression: URL password scrubbing & detection", () => {
  it("scrubs percent-encoded, plus-encoded, transformed password_name params, pathname and hash simultaneously", () => {
    const secret = "s3cr et/p@ss#1";
    const encoded = encodeURIComponent(secret);
    const plusEncoded = encoded.replace(/%20/g, "+");

    const bothQueryAndHash = `https://example.com/callback/${encoded}?pwd=transformed-hash-or-slice&other=1#token=${plusEncoded}`;
    const scrubbed = scrubPasswordFromUrl(bothQueryAndHash, secret, "pwd");
    expect(scrubbed).not.toContain("s3cr");
    expect(scrubbed).not.toContain(encoded);
    expect(scrubbed).not.toContain(plusEncoded);
    expect(scrubbed).not.toContain("transformed-hash-or-slice");
    expect(scrubbed).toContain("pwd=%5Bredacted%5D");
    expect(scrubbed).toContain("other=1");

    const invalidUrl = `not a valid url ?pwd=${plusEncoded}&raw=${secret}#${encoded}`;
    const scrubbedInvalid = scrubPasswordFromUrl(invalidUrl, secret, "pwd");
    expect(scrubbedInvalid).not.toContain(secret);
    expect(scrubbedInvalid).not.toContain(encoded);
    expect(scrubbedInvalid).not.toContain(plusEncoded);

    expect(urlCarriesPassword(`https://example.com/cb#secret=${plusEncoded}`, secret, "pwd")).toBe(true);
    expect(urlCarriesPassword(`https://example.com/cb/${encoded}`, secret, "pwd")).toBe(true);
    expect(urlCarriesPassword("https://example.com/cb?pwd=mutated", secret, "pwd")).toBe(true);
  });
});

describe("0.5.0 audit regression: findLoginFields form resolution & unique selectorFor", () => {
  type FakeNode = {
    nodeType: number;
    tagName: string;
    id: string;
    innerText?: string;
    value?: string;
    form?: FakeNode | null;
    parentElement: FakeNode | null;
    children: FakeNode[];
    attrs: Record<string, string>;
    getAttribute(k: string): string | null;
    getBoundingClientRect(): { width: number; height: number };
    closest(sel: string): FakeNode | null;
  };

  function makeDom(options: {
    formMethod?: string;
    btnFormMethod?: string;
    submitOwnsFormOnly?: boolean;
    bareInputs?: boolean;
  }) {
    const node = (tag: string, attrs: Record<string, string> = {}, extra: Partial<FakeNode> = {}): FakeNode => {
      const el: FakeNode = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id: attrs.id ?? "",
        parentElement: null,
        children: [],
        attrs,
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        getBoundingClientRect: () => ({ width: 120, height: 32 }),
        closest: (sel) => (sel === "form" && el.parentElement?.tagName === "FORM" ? el.parentElement : null),
        ...extra,
      };
      return el;
    };

    const body = node("body");
    const formAttrs: Record<string, string> = options.formMethod !== undefined ? { method: options.formMethod } : {};
    const form = node("form", formAttrs);
    const user = options.bareInputs
      ? node("input", { type: "text" })
      : node("input", { id: "u", type: "text", name: "user" });
    const pass = options.bareInputs
      ? node("input", { type: "password" })
      : node("input", { type: "password", name: "pwd" });
    const btnAttrs: Record<string, string> = {};
    if (options.btnFormMethod !== undefined) btnAttrs.formmethod = options.btnFormMethod;
    const btn = node("button", btnAttrs, { innerText: "Sign in" });

    if (options.submitOwnsFormOnly) {
      btn.form = form;
      body.children = [user, pass, btn];
    } else {
      user.form = form;
      pass.form = form;
      btn.form = form;
      form.children = [user, pass, btn];
      body.children = [form];
    }
    for (const parent of [body, form]) {
      for (const child of parent.children) child.parentElement = parent;
    }

    const all = [form, user, pass, btn];
    const matches = (el: FakeNode, sel: string): boolean => {
      if (sel === 'input[type="text"]') return el === user;
      if (sel === 'input[type="password"]') return el === pass;
      if (sel === "input") return el.tagName === "INPUT";
      if (sel === "button") return el === btn;
      if (sel === "#u") return el.id === "u";
      if (sel === 'input[name="user"]') return el.attrs.name === "user";
      if (sel === 'input[name="pwd"]') return el.attrs.name === "pwd";
      if (sel === 'button,input[type="submit"],[role="button"]') return el === btn;
      if (sel.includes(":nth-of-type(1)")) return el === user;
      if (sel.includes(":nth-of-type(2)")) return el === pass;
      return false;
    };

    const evaluate = vi.fn(async (script: string) =>
      vm.runInNewContext(script, {
        CSS: { escape: (s: string) => s },
        getComputedStyle: () => ({ display: "block", visibility: "visible" }),
        document: {
          body,
          documentElement: { nodeType: 1 },
          querySelectorAll: (sel: string) => all.filter((el) => matches(el, sel)),
          querySelector: (sel: string) => all.find((el) => matches(el, sel)) ?? null,
        },
      }),
    );
    return { session: { driver: { evaluate } } as unknown as SessionInternals, user, pass, matches };
  }

  it("detects unsafe GET when submit button references form via submitEl.form or whitespace formmethod falls back to form", async () => {
    const viaButtonForm = makeDom({ formMethod: "GET", submitOwnsFormOnly: true });
    const resA = await findLoginFields(viaButtonForm.session, {});
    expect(resA.unsafe_get).toBe(true);
    expect(resA.password_name).toBe("pwd");

    const whitespaceBtnMethod = makeDom({ formMethod: "get", btnFormMethod: "   " });
    const resB = await findLoginFields(whitespaceBtnMethod.session, {});
    expect(resB.unsafe_get).toBe(true);

    const postOverrideOnGetForm = makeDom({ formMethod: "get", btnFormMethod: "post" });
    const resC = await findLoginFields(postOverrideOnGetForm.session, {});
    expect(resC.unsafe_get).toBe(false);
  });

  it("produces distinct selectors for bare text and password inputs without id/name/autocomplete", async () => {
    const bare = makeDom({ bareInputs: true, formMethod: "post" });
    const res = await findLoginFields(bare.session, {});
    expect(res.username).not.toBe("");
    expect(res.password).not.toBe("");
    expect(res.password).not.toBe("input");
    expect(res.password).not.toBe(res.username);
    expect(bare.matches(bare.pass, res.password)).toBe(true);
    expect(bare.matches(bare.user, res.password)).toBe(false);
  });
});

describe("0.5.0 audit regression: settleNavigation stale lifecycle timestamp & client redirect", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores stale networkAlmostIdle from a previous navigation until the new navigation reaches networkAlmostIdle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T00:00:10.000Z"));
    const staleIdleFromPreviousPage = Date.now() - 5_000;
    let idleAt = staleIdleFromPreviousPage;
    const navStartedMs = Date.now();
    const session = {
      assertOpen: vi.fn(),
      driver: {
        evaluate: vi.fn(async () => ({ url: "https://example.com/new", ready: "complete", elements: 30 })),
        lastLifecycleAt: vi.fn(() => idleAt),
      },
    } as unknown as SessionInternals;

    const pending = settleNavigation(session, 6_000, navStartedMs);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(900);
    expect(settled).toBe(false);

    idleAt = Date.now();
    await vi.advanceTimersByTimeAsync(150);
    const result = await pending;
    expect(result.waited_ms).toBeGreaterThanOrEqual(900);
  });

  it("resets networkAlmostIdle baseline when location.href changes during client-side redirect", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T00:00:20.000Z"));
    const navStartedMs = Date.now();
    let currentUrl = "https://example.com/landing";
    let idleAt = navStartedMs + 100;
    const session = {
      assertOpen: vi.fn(),
      driver: {
        evaluate: vi.fn(async () => ({ url: currentUrl, ready: "complete", elements: 25 })),
        lastLifecycleAt: vi.fn(() => idleAt),
      },
    } as unknown as SessionInternals;

    const pending = settleNavigation(session, 6_000, navStartedMs);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(300);
    currentUrl = "https://example.com/app";
    await vi.advanceTimersByTimeAsync(700);
    // 重定向后的新页面尚未触发新的 networkAlmostIdle，不能踩着旧页面的 idleAt 提前在 300+600=900ms 返回
    expect(settled).toBe(false);

    idleAt = Date.now();
    await vi.advanceTimersByTimeAsync(150);
    const result = await pending;
    expect(result.waited_ms).toBeGreaterThanOrEqual(1_000);
  });
});

describe("0.5.0 audit regression: enforceSnapshotBudget surrogate safety & strict cap", () => {
  function baseSnapshot(overrides: Partial<MaloSnapshot> = {}): MaloSnapshot {
    return {
      url: "https://example.com/",
      title: "Budget",
      ready_state: "complete",
      viewport: { width: 1280, height: 800, dpr: 1 },
      scroll: { x: 0, y: 0, height: 800 },
      text: "",
      text_length: 0,
      headings: [],
      links: [],
      buttons: [],
      inputs: [],
      selects: [],
      forms: [],
      tables: [],
      landmarks: [],
      interactive: [],
      widgets: [],
      frames: [],
      dialogs: [],
      messages: [],
      truncated: { text: false, links: false },
      ...overrides,
    };
  }

  it("never splits a UTF-16 surrogate pair and strictly stays <= maxTotalChars even when frames_truncated is added", () => {
    const emojiText = "🚀".repeat(900);
    const snap = baseSnapshot({
      text: emojiText,
      text_length: emojiText.length,
      frames: Array.from({ length: 12 }, (_, index) => ({
        index,
        parent: null,
        url: `https://example.com/frame-${index}-${"x".repeat(40)}`,
        name: `f-${index}`,
        rect: { left: 0, top: 0, width: 100, height: 100 },
      })),
    });

    const capped = enforceSnapshotBudget(snap, 1_000);
    const serialized = JSON.stringify(capped);
    expect(serialized.length).toBeLessThanOrEqual(1_000);
    expect(capped.total_truncated).toBe(true);
    // 不允许出现孤立代理项转义 \ud83d / \ude80
    expect(serialized).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);
  });

  it("accounts for the missing comma when trimming a single-element list", () => {
    const snap = baseSnapshot({
      links: [{ text: "only-link-" + "a".repeat(650), href: "https://example.com/a", selector: "#a" }],
    });
    const capped = enforceSnapshotBudget(snap, 1_000);
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(1_000);
  });
});

describe("0.5.0 audit regression: run_steps observe_steps:false preserves observation on final action before assert", () => {
  it("observes on the final action step even when followed by assert / extract / snapshot", async () => {
    const observed = { url: "https://example.com/done", title: "Done", body_text: "ok" };
    const session = {
      act: vi.fn(async (action: { type: string; observe?: boolean }) => ({
        action: action.type,
        detail: "ok",
        observation: action.observe === false ? null : observed,
      })),
      assertExpectations: vi.fn(async () => ({
        ok: true,
        passed: true,
        checks: [{ kind: "visible", expected: true, actual: true, ok: true }],
        url: "https://example.com/done",
        title: "Done",
        waited_ms: 1,
      })),
      extract: vi.fn(async () => ({ selector: "#x", mode: "text", count: 0, matches: [], truncated: false })),
      saveRunReport: vi.fn(async () => "/tmp/run.json"),
    } as unknown as MaloToolSession;

    const { result } = await invokeMaloTool(
      "run_steps",
      {
        observe_steps: false,
        steps: [
          { type: "fill", selector: "#name", text: "Alice" },
          { type: "click", selector: "#save" },
          { type: "assert", visible: "#toast" },
          { type: "extract", selector: "#toast" },
        ],
      },
      session,
    );

    const report = result as MaloRunReport;
    expect(report.ok).toBe(true);
    expect((report.steps[0].result as { observation: unknown }).observation).toBeNull();
    expect((report.steps[1].result as { observation: unknown }).observation).toEqual(observed);
  });
});

describe("0.5.0 audit regression: loadAccountProfile accepts optional profile aligned with Python preflight", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("loads an account entry carrying an optional profile name", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "malo-acc-parity-"));
    roots.push(root);
    const file = path.join(root, "accounts.json");
    await writeFile(
      file,
      JSON.stringify({
        schema_version: 1,
        accounts: {
          staging: {
            origin: "https://stage.example.test",
            login_url: "https://stage.example.test/login",
            username: "demo@example.test",
            password_env: "MALO_STAGE_PASS",
            username_selector: "#u",
            password_selector: "#p",
            submit_selector: "#go",
            success_url: "/home",
            profile: "stage-shared",
          },
        },
      }),
      { mode: 0o600 },
    );
    await chmod(file, 0o600);

    const loaded = await loadAccountProfile("staging", { file });
    expect(loaded.profile).toBe("stage-shared");
  });
});
