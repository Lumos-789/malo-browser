import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { LeaseManager } from "../../src/main/malo/lease-manager";
import { isProcessAlive } from "../../src/main/malo/lease-manager";

const exitedPid = (): number => {
  const child = spawnSync(process.execPath, ["-e", ""], { encoding: "utf-8" });
  if (child.error || child.status !== 0) throw child.error ?? new Error(`辅助进程退出码 ${child.status}`);
  return child.pid;
};

describe("LeaseManager holder pid", () => {
  it("records the holder pid only when the request carried one", () => {
    const manager = new LeaseManager(60_000);
    expect(manager.create("agent-a", 7411, 0, "proc-a", 4242).holderPid).toBe(4242);
    expect(manager.create("agent-b", 7412, 0).holderPid).toBeNull();
  });

  it("reaps exactly the leases whose holder process is gone, whatever their TTL", () => {
    const manager = new LeaseManager(60_000);
    const now = Date.now();
    const alive = manager.create("agent-a", 7411, now, "proc-a", 100);
    const dead = manager.create("agent-b", 7412, now, "proc-b", 200);
    const legacy = manager.create("agent-c", 7413, now, null, null);
    const untracked = manager.create("agent-d", 7414, now, "proc-d");

    const reaped = manager.reapDeadHolders((pid) => pid === 100);

    expect(reaped.map((lease) => lease.id)).toEqual([dead.id]);
    // 租期还远没到，照样收回：回收器不看 TTL
    expect(dead.expiresAtMs).toBeGreaterThan(Date.now());
    expect(manager.list().map((lease) => lease.id)).toEqual([alive.id, legacy.id, untracked.id]);
    // 再跑一遍是空操作，不会重复回收
    expect(manager.reapDeadHolders((pid) => pid === 100)).toEqual([]);
  });

  it("follows a reused lease to the process that now holds it", () => {
    const manager = new LeaseManager(60_000);
    const first = manager.create("agent-a", 7411, 0, "stable-holder", 100);
    manager.reattachHolder(first.id, 300);

    expect(manager.get(first.id)?.holderPid).toBe(300);
    // 回收器只看新进程：新进程活着就留着，旧进程是死是活都不再影响这份租约
    expect(manager.reapDeadHolders((pid) => pid === 300)).toEqual([]);
    expect(manager.reapDeadHolders((pid) => pid === 100).map((lease) => lease.id)).toEqual([first.id]);
  });

  it("stops tracking a holder whose pid cannot be probed from this machine", () => {
    const manager = new LeaseManager(60_000);
    const lease = manager.create("agent-a", 7411, 0, "stable-holder", 100);
    manager.reattachHolder(lease.id, null);

    expect(manager.reapDeadHolders(() => false)).toEqual([]);
    expect(manager.get(lease.id)?.holderPid).toBeNull();
  });

  it("refuses to reattach an unknown lease", () => {
    expect(() => new LeaseManager(60_000).reattachHolder("lease-missing", 1)).toThrow("lease 不存在");
  });
});

describe("isProcessAlive", () => {
  it("reports the current process as alive", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it("reports a process that has already exited as dead", () => {
    expect(isProcessAlive(exitedPid())).toBe(false);
  });
});
