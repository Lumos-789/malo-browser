import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchMaloDaemon, type MaloDaemon, type MaloDaemonOptions } from "../../src/main/malo/daemon";

type Harness = {
  daemon: MaloDaemon;
  post(body: Record<string, unknown>): Promise<Response>;
  leases(): Promise<Array<{ lease_id: string }>>;
  release(id: string): Promise<void>;
};

const daemons: MaloDaemon[] = [];
const dirs: string[] = [];
const children: ChildProcess[] = [];

// 回环上的空闲端口：先让系统随便给一个，再关掉留给 daemon 用（测试之间可能撞，daemon 会跳过被占的租约端口）
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function startDaemon(overrides: Partial<MaloDaemonOptions> = {}): Promise<Harness> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "malo-daemon-holder-"));
  dirs.push(dataDir);
  const brokerPort = await freePort();
  // 系统给的临时端口是连号的：租约池要避开 broker 端口且不能越过 65535
  let leaseBase = await freePort();
  for (let attempt = 0; leaseBase > 65532 || (brokerPort >= leaseBase && brokerPort <= leaseBase + 3); attempt += 1) {
    if (attempt > 20) throw new Error("找不到与 broker 端口不相交的租约端口池");
    leaseBase = leaseBase > 65528 ? await freePort() : leaseBase + 4;
  }
  const daemon = await launchMaloDaemon({
    brokerPort,
    portMin: leaseBase,
    portMax: leaseBase + 3,
    leaseTtlMs: 30_000,
    sessionIdleMs: 60_000,
    maxSessionsPerLease: 4,
    maxSessionsTotal: 16,
    artifactTtlHours: 0,
    profileCacheIdleHours: 0,
    profileTtlDays: 0,
    dataDir,
    reaperIntervalMs: 40,
    visibleGraceMs: 5 * 60_000,
    ...overrides,
  });
  daemons.push(daemon);
  const { token } = JSON.parse(await readFile(daemon.brokerFile, "utf8")) as { token: string };
  const call = (route: string, init: RequestInit = {}) =>
    fetch(`${daemon.endpoint}${route}`, {
      ...init,
      headers: { "x-malo-broker-token": token, "content-type": "application/json" },
    });
  return {
    daemon,
    post: (body) => call("/v1/leases", { method: "POST", body: JSON.stringify(body) }),
    leases: async () => {
      const response = await call("/v1/leases");
      return ((await response.json()) as { leases: Array<{ lease_id: string }> }).leases;
    },
    release: async (id) => {
      const response = await call(`/v1/leases/${id}`, { method: "DELETE" });
      if (!response.ok) throw new Error(`release ${id} -> ${response.status}`);
    },
  };
}

async function eventually(check: () => Promise<boolean>, timeoutMs: number): Promise<number> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await check()) return Date.now() - startedAt;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${timeoutMs}ms 内条件没有成立`);
}

function liveHolder(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
  children.push(child);
  return child;
}

function exitedPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""], { encoding: "utf-8" });
  if (child.error || child.status !== 0) throw child.error ?? new Error(`辅助进程退出码 ${child.status}`);
  return child.pid;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill();
  vi.restoreAllMocks();
  for (const daemon of daemons.splice(0)) await daemon.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("malo daemon holder exit", () => {
  it("releases a lease seconds after its holder process exits, not after the TTL or the visible grace", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const harness = await startDaemon();
    const holder = liveHolder();
    const created = await harness.post({ agent_id: "agent-a", holder: "proc-a", holder_pid: holder.pid });
    expect(created.status).toBe(201);
    const { lease_id: leaseId } = (await created.json()) as { lease_id: string };

    // 持有者活着：租期 30 秒、无人心跳也不会被回收器碰
    await sleep(300);
    expect((await harness.leases()).map((lease) => lease.lease_id)).toEqual([leaseId]);

    const exitedAt = Date.now();
    holder.kill();
    await eventually(async () => (await harness.leases()).length === 0, 3_000);

    // 回收器 40ms 一跳：正常在几百毫秒内收掉，远小于 30 秒租期与 5 分钟可见宽限
    expect(Date.now() - exitedAt).toBeLessThan(2_000);
  });

  it("never lets a live holder pid keep an expired lease alive", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const harness = await startDaemon({ leaseTtlMs: 200 });
    const created = await harness.post({ agent_id: "agent-a", holder: "proc-a", holder_pid: process.pid });
    expect(created.status).toBe(201);

    await eventually(async () => (await harness.leases()).length === 0, 3_000);
  });

  it("follows a reused lease to the process that holds it now", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const harness = await startDaemon();
    const first = liveHolder();
    const body = { agent_id: "agent-a", holder: "stable-holder" };
    const created = (await (await harness.post({ ...body, holder_pid: first.pid })).json()) as {
      lease_id: string;
    };

    // 同一持有者换进程接手：拿回同一份租约，回收器改看新进程
    const resumed = await harness.post({ ...body, holder_pid: process.pid });
    expect(resumed.status).toBe(201);
    expect(((await resumed.json()) as { lease_id: string }).lease_id).toBe(created.lease_id);

    first.kill();
    await sleep(400);
    expect((await harness.leases()).map((lease) => lease.lease_id)).toEqual([created.lease_id]);

    await harness.release(created.lease_id);
    expect(await harness.leases()).toEqual([]);
  });

  it("falls back to the TTL for a holder pid it cannot see on this machine", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const harness = await startDaemon({ leaseTtlMs: 400 });
    const created = await harness.post({ agent_id: "agent-a", holder: "proc-a", holder_pid: exitedPid() });
    expect(created.status).toBe(201);

    // 看不见的 pid 不跟：不能一建好就当成「持有者已退出」回收，按租期走
    await sleep(200);
    expect((await harness.leases()).length).toBe(1);
    await eventually(async () => (await harness.leases()).length === 0, 3_000);
  });

  it("advertises lease.holder_exit and still accepts leases that carry no pid", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const harness = await startDaemon();
    const health = (await (await fetch(`${harness.daemon.endpoint}/health`)).json()) as {
      features: string[];
    };
    expect(health.features).toContain("lease.holder_exit");

    const legacy = await harness.post({ agent_id: "legacy", holder: "proc-legacy" });
    const anonymous = await harness.post({ agent_id: "anonymous" });
    expect([legacy.status, anonymous.status]).toEqual([201, 201]);
    const listed = await harness.leases();
    expect(listed.map((lease) => lease.lease_id)).toHaveLength(2);

    const bad = await harness.post({ agent_id: "agent-a", holder_pid: 0 });
    expect(bad.status).toBe(400);
  });
});
