import { describe, expect, it, vi } from "vitest";
import { waitFor } from "../../src/main/malo/actions/wait";
import type { PageContext } from "../../src/main/malo/frames";
import type { SessionInternals } from "../../src/main/malo/session-internals";

const DEFAULT_TIMEOUT_MS = 10_000;

// waitFor 不碰 session（输入事件、事件记录都不经过它），只需要一个页面上下文
const session = {} as unknown as SessionInternals;

function context(evaluate: (expression: string) => Promise<unknown>): PageContext {
  return { frame: null, evaluate } as unknown as PageContext;
}

describe("wait_for 的 timeout_ms 上界", () => {
  it("超过清单上界 120000 立即拒绝并点名范围，不进轮询", async () => {
    const evaluate = vi.fn(async () => true);

    await expect(
      waitFor(
        session,
        context(evaluate),
        { type: "wait_for", selector: "#x", timeout_ms: 120_001 },
        DEFAULT_TIMEOUT_MS,
      ),
    ).rejects.toMatchObject({
      code: "E_UNSUPPORTED",
      message: expect.stringContaining("0-120000"),
    });
    await expect(
      waitFor(
        session,
        context(evaluate),
        { type: "wait_for", text: "done", timeout_ms: 600_000 },
        DEFAULT_TIMEOUT_MS,
      ),
    ).rejects.toMatchObject({ code: "E_UNSUPPORTED", message: expect.stringContaining("0-120000") });
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("上界之内（含 120000 本身）照常进入轮询", async () => {
    const evaluate = vi.fn(async () => true);

    await expect(
      waitFor(
        session,
        context(evaluate),
        { type: "wait_for", selector: "#x", timeout_ms: 120_000 },
        DEFAULT_TIMEOUT_MS,
      ),
    ).resolves.toBe("selector visible: #x");
    expect(evaluate).toHaveBeenCalledOnce();
  });

  it("调用方给的 timeout_ms 被遵守：等满这个时长才超时，报错里的毫秒数就是它", async () => {
    vi.useFakeTimers();
    try {
      const evaluate = vi.fn(async () => false);
      const pending = waitFor(
        session,
        context(evaluate),
        { type: "wait_for", selector: "#x", timeout_ms: 2_500 },
        DEFAULT_TIMEOUT_MS,
      );
      let outcome: unknown = "still waiting";
      void pending.then(
        () => {
          outcome = "resolved";
        },
        (error: unknown) => {
          outcome = error;
        },
      );

      await vi.advanceTimersByTimeAsync(2_499);
      expect(outcome).toBe("still waiting");
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toMatchObject({
        code: "E_STEP_TIMEOUT",
        message: expect.stringContaining("2500ms 内元素未达到 visible：#x"),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
