#!/usr/bin/env node
// 默认自己起一个临时数据目录的隔离 daemon 跑完整链路，跑完即停、临时目录即删；
// 显式给 broker.json 路径时才连现成的 daemon（那个 daemon 不会被停）。
// 用法：node scripts/malo-smoke.mjs [broker.json] [fixtureBase]
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createProbe } from "node:net";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const explicitBrokerFile = process.argv[2];
const fixtureBase = process.argv[3] ?? "http://127.0.0.1:4788";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createProbe();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startIsolatedDaemon() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "malo-smoke-"));
  const brokerPort = await freePort();
  let portMin = await freePort();
  while (portMin <= brokerPort + 1) portMin = await freePort();
  const env = { ...process.env };
  // 设了它 Electron 会当成普通 Node 跑，应用根本起不来
  delete env.ELECTRON_RUN_AS_NODE;
  const lines = [];
  const child = spawn(
    path.join(repoRoot, "node_modules", ".bin", "electron"),
    [
      ".",
      "--mode=daemon",
      `--data-dir=${dataDir}`,
      `--daemon-port=${brokerPort}`,
      `--port-min=${portMin}`,
      `--port-max=${portMin + 3}`,
      "--idle-exit-seconds=0",
    ],
    { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const collect = (stream) => {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => lines.push(...chunk.split("\n")));
  };
  collect(child.stdout);
  collect(child.stderr);
  const brokerFile = path.join(dataDir, "broker.json");
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const broker = JSON.parse(await readFile(brokerFile, "utf8"));
      const response = await fetch(`${broker.endpoint}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        return {
          brokerFile,
          log: () => lines.join("\n"),
          stop: async () => {
            if (child.exitCode === null) {
              child.kill("SIGTERM");
              await new Promise((resolve) => {
                const killer = setTimeout(() => child.kill("SIGKILL"), 10_000);
                child.once("exit", () => {
                  clearTimeout(killer);
                  resolve();
                });
              });
            }
            await rm(dataDir, { recursive: true, force: true });
          },
        };
      }
    } catch {
      // 还没就绪，接着等
    }
    await sleep(300);
  }
  if (child.exitCode === null) child.kill("SIGKILL");
  await rm(dataDir, { recursive: true, force: true });
  throw new Error(`隔离 daemon 60s 内没就绪（exit=${child.exitCode}）。日志尾：\n${lines.slice(-40).join("\n")}`);
}

async function runSmoke(brokerFile) {
  const LOGIN_TEST_PAGE = `<!doctype html>
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <title>Malo smoke test login</title>
    </head>
    <body>
      <h1>Smoke test login</h1>
      <form id="login">
        <label for="username">Username</label>
        <input id="username" name="username" autocomplete="username" />
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" />
      <p id="error" role="alert"></p>
      <button id="submit" type="submit">Sign in</button>
      </form>
      <script>
        const persist = new URLSearchParams(location.search).get("persist") === "1";
        if (persist && document.cookie.split("; ").includes("smoke_session=1")) {
          location.replace("/signed-in?restored=1");
        }
        // 受控组件（React 一类）会把输入写回 value 属性，这里照做，好让 html / attributes 的脱敏有东西可挡
        document.getElementById("password").addEventListener("input", (event) => {
          event.target.setAttribute("value", event.target.value);
        });
        document.getElementById("login").addEventListener("submit", (event) => {
          event.preventDefault();
          const ok =
            document.getElementById("username").value === "demo" &&
            document.getElementById("password").value === "secret";
          if (!ok) {
            document.getElementById("error").textContent = "Invalid credentials";
            return;
          }
          if (persist) document.cookie = "smoke_session=1; path=/";
          location.href = "/signed-in";
        });
      </script>
    </body>
  </html>`;

  // 工具层实验页：固定侧栏（自己的滚动条，用来验证滚轮落点）、role 组件、记录按键的输入框、开新窗口的链接
  const LAB_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>lab</title><style>
    html, body { margin: 0; height: 100%; }
    #side { position: fixed; left: 0; top: 0; width: 180px; height: 100%; overflow-y: auto; background: #eef; }
    #main { margin-left: 200px; height: 3200px; position: relative; }
    #scroller { position: absolute; left: 240px; top: 40px; width: 200px; height: 120px; overflow-y: auto; border: 1px solid #ccc; }
    #scroller > div { height: 1200px; }
    [role="tab"] { display: inline-block; padding: 4px 10px; cursor: pointer; }
  </style></head><body>
    <aside id="side"><div style="height: 2400px">side</div></aside>
    <main id="main">
      <div id="scroller"><div>inner</div></div>
      <div role="tablist" id="tabs" style="position: absolute; left: 500px; top: 40px">
        <span role="tab" aria-selected="true" id="tab-1" onclick="pick(1)">One</span>
        <span role="tab" aria-selected="false" id="tab-2" onclick="pick(2)">Two</span>
        <span role="tab" aria-selected="false" id="tab-3" onclick="pick(3)">Three</span>
      </div>
      <input id="type-target" style="position: absolute; left: 500px; top: 100px; width: 200px">
      <a id="popup-link" href="/lab?popup=1" target="_blank" style="position: absolute; left: 500px; top: 140px">open new window</a>
    </main>
    <script>
      const mirror = (el) => { el.dataset.scrollTop = String(Math.round(el.scrollTop)); };
      const side = document.getElementById("side");
      const scroller = document.getElementById("scroller");
      side.addEventListener("scroll", () => mirror(side));
      scroller.addEventListener("scroll", () => mirror(scroller));
      mirror(side);
      mirror(scroller);
      const input = document.getElementById("type-target");
      window.typedKeys = [];
      document.addEventListener("keydown", (event) => {
        window.typedKeys.push([event.key, event.keyCode]);
        input.dataset.keys = JSON.stringify(window.typedKeys);
      });
      input.addEventListener("input", () => { input.dataset.value = input.value; });
      window.pick = (n) => {
        document.querySelectorAll('[role="tab"]').forEach((el, index) => el.setAttribute("aria-selected", String(index === n - 1)));
      };
    </script>
  </body></html>`;

  // iframe 页面：host 挂一个同源 iframe 和一个跨域 iframe（localhost 与 127.0.0.1 是不同的站，跨域的那个会进独立进程），
  // 同源的那个里面再嵌一个 grand
  const GRAND_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>grand</title></head><body style="margin:0">
    <button id="g" style="position:absolute;left:10px;top:10px;width:60px;height:20px" onclick="document.title='grand-clicked'">grand button</button>
    <p id="label">grand content</p>
  </body></html>`;
  const CHILD_PAGE = (who) => `<!doctype html><html><head><meta charset="utf-8"><title>child</title><style>body { margin: 0; }</style></head><body>
    <button id="b" style="position:absolute;left:20px;top:30px;width:80px;height:30px" onclick="document.title='clicked';document.getElementById('state').textContent='clicked'">inner</button>
    <input id="i" style="position:absolute;left:20px;top:80px;width:120px;height:24px">
    <input type="file" id="f" style="position:absolute;left:20px;top:115px" onchange="document.getElementById('file-name').textContent=this.files[0]?this.files[0].name:'none'">
    <strong id="file-name" style="position:absolute;left:200px;top:115px">none</strong>
    <span id="state"></span>
    <p id="label">child ${who}</p>
    <span role="tab" aria-selected="false">tab-in-frame</span>
    ${who === "same" ? '<iframe id="nested" src="/grand" style="position:absolute;left:40px;top:150px;width:100px;height:60px;border:0"></iframe>' : ""}
    <div style="position:absolute;top:3000px;width:10px;height:10px">tail</div>
    <script>
      const root = document.documentElement;
      const mark = () => { root.dataset.scrollY = String(Math.round(scrollY)); };
      addEventListener("scroll", mark);
      mark();
    </script>
  </body></html>`;

  // 服务端判定的登录页：表单 POST 到服务端，密码不出现在页面脚本里；错误凭据由服务端重新渲染出报错
  const LOGIN_POST_PAGE = `<!doctype html>
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <title>Malo smoke test login</title>
    </head>
    <body>
      <h1>Smoke test login</h1>
      <form id="login" method="post" action="/post-login">
        <input id="username" name="username" autocomplete="username" />
        <input id="password" name="password" type="password" autocomplete="current-password" />
        <p id="error" role="alert">__ERROR__</p>
        <button id="submit" type="submit">Sign in</button>
      </form>
    </body>
  </html>`;

  let smokePort = 0;
  const loginServer = createServer((request, response) => {
    const url = request.url ?? "/";
    if (request.method === "POST" && url.startsWith("/post-login")) {
      void (async () => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const fields = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        if (fields.get("username") === "demo" && fields.get("password") === "secret") {
          response.writeHead(302, { location: "/signed-in" });
          response.end();
          return;
        }
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(LOGIN_POST_PAGE.replace("__ERROR__", "Invalid credentials"));
      })();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    let page;
    if (url.startsWith("/signed-in")) page = "<!doctype html><title>Signed in</title><h1>Signed in</h1>";
    else if (url.startsWith("/post-login")) page = LOGIN_POST_PAGE.replace("__ERROR__", "");
    else if (url.startsWith("/lab")) page = LAB_PAGE;
    else if (url.startsWith("/grand")) page = GRAND_PAGE;
    else if (url.startsWith("/host")) {
      page = `<!doctype html><html><head><meta charset="utf-8"><title>host</title></head><body style="margin:0">
        <h1 id="h">host page</h1>
        <iframe id="same" src="/child?who=same" style="position:absolute;left:100px;top:50px;width:300px;height:200px;border:0"></iframe>
        <iframe id="cross" src="http://localhost:${smokePort}/child?who=cross" style="position:absolute;left:500px;top:300px;width:300px;height:200px;border:0"></iframe>
      </body></html>`;
    } else if (url.startsWith("/child")) page = CHILD_PAGE(new URL(url, "http://127.0.0.1").searchParams.get("who") ?? "plain");
    else page = LOGIN_TEST_PAGE;
    response.end(page);
  });
  await new Promise((resolve) => loginServer.listen(0, "127.0.0.1", resolve));
  const loginBase = `http://127.0.0.1:${loginServer.address().port}`;
  smokePort = loginServer.address().port;

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  async function requestJson(base, path, { method = "GET", headers = {}, body } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // callers assert on status and text for non-JSON failures
    }
    return { status: response.status, json, text };
  }

  /** 一条请求必须在时限内回来：回不来就是被挂住了，带着说明失败，而不是让整条冒烟卡死。 */
  async function within(ms, message, call) {
    let timer;
    try {
      return await Promise.race([
        call(),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(message)), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function brokerCall(broker, path, options = {}) {
    return requestJson(broker.endpoint, path, {
      ...options,
      headers: { "x-malo-broker-token": broker.token, ...options.headers },
    });
  }

  function leaseCall(lease, path, options = {}) {
    return requestJson(lease.endpoint, path, {
      ...options,
      headers: { "x-malo-lease-token": lease.token, ...options.headers },
    });
  }

  function sessionCall(lease, session, path, options = {}) {
    return leaseCall(lease, path, {
      ...options,
      headers: { "x-malo-session-token": session.session_token, ...options.headers },
    });
  }

  const broker = JSON.parse(await readFile(brokerFile, "utf8"));
  const health = await requestJson(broker.endpoint, "/health");
  assert(health.status === 200 && health.json?.service === "malo-broker", "broker health 失败");
  // 隔离 daemon 没带 CDP 调试口：握手里如实暴露，客户端据此知道这条无鉴权通道是否开着
  assert(health.json?.debug_port === null, `隔离 daemon 不该开调试口：${JSON.stringify(health.json)}`);

  const leaseA = (await brokerCall(broker, "/v1/leases", {
    method: "POST",
    body: { agent_id: "smoke-agent-a" },
  })).json;
  const leaseB = (await brokerCall(broker, "/v1/leases", {
    method: "POST",
    body: { agent_id: "smoke-agent-b" },
  })).json;
  assert(leaseA && leaseB, "lease 创建失败");
  assert(leaseA.endpoint !== leaseB.endpoint, "两个 agent 拿到了同一个端口");
  assert(leaseA.token !== leaseB.token, "两个 agent 拿到了同一个 token");

  const a1 = (await leaseCall(leaseA, "/v1/sessions", {
    method: "POST",
    body: { name: "alpha", width: 1280, height: 800 },
  })).json;
  const a2 = (await leaseCall(leaseA, "/v1/sessions", {
    method: "POST",
    body: { name: "beta", width: 1280, height: 800 },
  })).json;
  const b1 = (await leaseCall(leaseB, "/v1/sessions", {
    method: "POST",
    body: { name: "gamma", width: 1280, height: 800 },
  })).json;
  assert(a1 && a2 && b1, "session 创建失败");
  assert(a1.session_token !== a2.session_token, "同一 lease 下的 session token 重复");
  assert(a1.downloads_dir !== a2.downloads_dir, "session 下载目录串用");
  assert(a1.artifacts_dir !== a2.artifacts_dir, "session 产物目录串用");
  assert(a1.downloads_dir.includes(a1.session_id), "下载目录没有绑定 session id");

  for (const [lease, session, who] of [
    [leaseA, a1, "a1"],
    [leaseA, a2, "a2"],
    [leaseB, b1, "b1"],
  ]) {
    const response = await sessionCall(
      lease,
      session,
      "/v1/sessions/" + session.session_id + "/navigate",
      { method: "POST", body: { url: `${fixtureBase}/index.html?compare=1&who=${who}` } },
    );
    assert(response.status === 200, `session ${who} 导航失败：${response.status} ${response.text}`);
    assert(response.json.url.includes(`who=${who}`), `session ${who} URL 串用`);
  }

  const lightA1 = (await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/observe?mode=light`)).json;
  const lightA2 = (await sessionCall(leaseA, a2, `/v1/sessions/${a2.session_id}/observe?mode=light`)).json;
  assert(lightA1.url.includes("who=a1") && lightA2.url.includes("who=a2"), "light observation URL 串用");
  assert(lightA1.dom.interactive > 0, "light observation 缺少可交互元素统计");

  const tools = (await leaseCall(leaseA, "/v1/tools")).json;
  assert(
    tools?.tools?.some((tool) => tool.name === "snapshot") &&
      tools?.tools?.some((tool) => tool.name === "extract"),
    "工具清单缺少 snapshot / extract",
  );
  // 人工信号已删除，watch 仍在：清单 27 个工具，含 watch
  assert(tools.tools.some((tool) => tool.name === "watch"), "工具清单缺少 watch");
  assert(tools.tools.length === 27, `工具数不对：${tools.tools.length}`);

  const snapshot = await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/snapshot`, {
    method: "POST",
    body: { max_chars: 4000, max_items: 80 },
  });
  assert(snapshot.status === 200, `snapshot 失败：${snapshot.status} ${snapshot.text}`);
  assert(snapshot.json.result.headings.length > 0, "snapshot 没有 headings");
  assert(snapshot.json.result.buttons.length > 0, "snapshot 没有 buttons");
  assert(snapshot.json.result.inputs.length > 0, "snapshot 没有 inputs");
  assert(snapshot.json.result.text.length > 100, "snapshot 文本过短");

  const extracted = await sessionCall(
    leaseA,
    a1,
    `/v1/sessions/${a1.session_id}/tools/extract`,
    {
      method: "POST",
      body: { selector: '[data-demo-id="review-count"]', mode: "text" },
    },
  );
  assert(extracted.status === 200, `extract 失败：${extracted.status} ${extracted.text}`);
  assert(extracted.json.result.matches[0]?.text === "0", "extract 没有读到计数值");

  const crossToken = await requestJson(leaseA.endpoint, `/v1/sessions/${a2.session_id}`, {
    headers: {
      "x-malo-lease-token": leaseA.token,
      "x-malo-session-token": a1.session_token,
    },
  });
  assert(crossToken.status === 401, `session token 越权访问未被拒绝：${crossToken.status}`);

  const fill = await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/fill`, {
    method: "POST",
    body: { selector: '[data-demo-id="search"]', text: "风险" },
  });
  assert(fill.status === 200, `fill 失败：${fill.status} ${fill.text}`);
  assert(fill.json.result.observation.body_text.includes("风险订单"), "fill 后没有过滤出风险订单");

  const untouchedA2 = (await sessionCall(leaseA, a2, `/v1/sessions/${a2.session_id}/observe?mode=light`)).json;
  assert(untouchedA2.body_text.includes("华东渠道首批铺货"), "session a1 的输入污染了 session a2");

  // --- fill 落地链：受控输入被覆盖层吞点击，靠 JS 聚焦兜底层落地并回读校验 ---
  const stubbornTitle = "标题十九字验证文案一二三四五六七八九十";
  const stubbornFill = await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/fill`, {
    method: "POST",
    body: { selector: '[data-demo-id="title-input"]', text: stubbornTitle },
  });
  assert(stubbornFill.status === 200, `覆盖层输入框 fill 失败：${stubbornFill.status} ${stubbornFill.text}`);
  const titleCount = (await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/extract`, {
    method: "POST",
    body: { selector: '[data-demo-id="title-count"]', mode: "text", all: false },
  })).json;
  assert(
    titleCount.result.matches[0]?.text === "19/30",
    `标题计数没跟上受控状态：${titleCount.result.matches[0]?.text}`,
  );

  // --- fill 负控：不可填元素必须 E_FILL_NOT_LANDED，不报假成功 ---
  const unfillable = await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/fill`, {
    method: "POST",
    body: { selector: '[data-demo-id="edit-state"]', text: "hack" },
  });
  assert(unfillable.status === 400, `不可填元素应 400：${unfillable.status} ${unfillable.text}`);
  assert(
    unfillable.json?.error?.code === "E_FILL_NOT_LANDED" || unfillable.text.includes("E_FILL_NOT_LANDED"),
    `缺 E_FILL_NOT_LANDED 证据：${unfillable.text}`,
  );

  // --- click text：裸 span（无类名无 id）按可见文本点击 ---
  const editTextClick = await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/click`, {
    method: "POST",
    body: { text: "编辑作品" },
  });
  assert(editTextClick.status === 200, `text 点击失败：${editTextClick.status} ${editTextClick.text}`);
  const editState = (await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/extract`, {
    method: "POST",
    body: { selector: '[data-demo-id="edit-state"]', mode: "text", all: false },
  })).json;
  assert(editState.result.matches[0]?.text === "open", `裸 span 点击没生效：${editState.result.matches[0]?.text}`);

  // --- extract rect + drag：坐标取自 rect，pointer 滑块被拖到 80% 档 ---
  const knobRect = (await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/extract`, {
    method: "POST",
    body: { selector: '[data-demo-id="drag-knob"]', mode: "rect", all: false },
  })).json;
  const trackRect = (await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/extract`, {
    method: "POST",
    body: { selector: '[data-demo-id="drag-track"]', mode: "rect", all: false },
  })).json;
  const knob = knobRect.result.matches[0]?.rect;
  const track = trackRect.result.matches[0]?.rect;
  assert(knob && track && track.width > 200, `rect 提取异常：${JSON.stringify(knobRect.result)}`);
  const drag = await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/drag`, {
    method: "POST",
    body: { from_x: Math.round(knob.x), from_y: Math.round(knob.y), to_x: Math.round(track.left + track.width * 0.8), to_y: Math.round(knob.y), steps: 16 },
  });
  assert(drag.status === 200, `drag 失败：${drag.status} ${drag.text}`);
  const dragValue = (await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/extract`, {
    method: "POST",
    body: { selector: '[data-demo-id="drag-value"]', mode: "text", all: false },
  })).json;
  const dragPercent = Number(dragValue.result.matches[0]?.text);
  assert(dragPercent >= 70 && dragPercent <= 90, `拖拽没驱动 pointer 滑块：value=${dragPercent}`);

  const focus = await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/focus`, {
    method: "POST",
    body: { selector: '[data-demo-id="search"]' },
  });
  assert(focus.status === 200, `focus 失败：${focus.status} ${focus.text}`);

  const hover = await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/hover`, {
    method: "POST",
    body: { selector: '[data-demo-id="increment"]' },
  });
  assert(hover.status === 200, `hover 失败：${hover.status} ${hover.text}`);

  const scrollIntoView = await sessionCall(
    leaseA,
    a1,
    `/v1/sessions/${a1.session_id}/tools/scroll_into_view`,
    { method: "POST", body: { selector: '[data-demo-id="increment"]' } },
  );
  assert(scrollIntoView.status === 200, `scroll_into_view 失败：${scrollIntoView.status} ${scrollIntoView.text}`);

  const click = await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/click`, {
    method: "POST",
    body: { selector: '[data-demo-id="increment"]' },
  });
  assert(click.status === 200, `click 失败：${click.status} ${click.text}`);
  assert(click.json.result.action === "click", "click 工具没有返回动作结果");

  await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/navigate`, {
    method: "POST",
    body: { url: `${fixtureBase}/index.html?compare=1&who=a1-second` },
  });
  const history = await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/history`, {
    method: "POST",
    body: { action: "back" },
  });
  assert(history.status === 200, `history 失败：${history.status} ${history.text}`);
  await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/sleep`, {
    method: "POST",
    body: { ms: 500 },
  });
  const afterHistory = (await sessionCall(
    leaseA,
    a1,
    `/v1/sessions/${a1.session_id}/observe?mode=light`,
  )).json;
  assert(afterHistory.url.includes("who=a1"), `history back 后 URL 不对：${afterHistory.url}`);

  const events = (await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/events?after=0`)).json;
  assert(
    events.events.some((event) => event.type === "action.completed"),
    "session 事件流没有记录动作完成",
  );
  const toolEvents = await sessionCall(leaseA, a1, `/v1/sessions/${a1.session_id}/tools/events`, {
    method: "POST",
    body: { after: 0, limit: 20 },
  });
  assert(toolEvents.status === 200, `tools/events 失败：${toolEvents.status} ${toolEvents.text}`);
  assert(toolEvents.json.result.events.length > 0, "tools/events 没有返回事件");

  const screenshot = await sessionCall(
    leaseA,
    a1,
    `/v1/sessions/${a1.session_id}/observe?mode=screenshot&max_chars=200`,
  );
  assert(screenshot.status === 200, `截图失败：${screenshot.status}`);
  const png = Buffer.from(screenshot.json.screenshot.base64, "base64");
  assert(png.length > 5_000, `截图过小：${png.length} bytes`);
  assert(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "截图不是 PNG");

  // --- 工具层：滚轮落点 / role 组件 / 坐标口径 / 逐字键入 / 命名键键码 / 弹窗上报 / 事件留档 ---
  const a1Path = (path) => `/v1/sessions/${a1.session_id}${path}`;
  const a1Tool = async (tool, body) => {
    const response = await sessionCall(leaseA, a1, a1Path(`/tools/${tool}`), { method: "POST", body });
    assert(response.status === 200, `${tool} 失败：${response.status} ${response.text}`);
    return response.json.result;
  };
  const attribute = async (selector, name) =>
    (await a1Tool("extract", { selector, mode: "attributes", attributes: [name], all: false })).matches[0]?.attributes[name];

  await sessionCall(leaseA, a1, a1Path("/navigate"), { method: "POST", body: { url: `${loginBase}/lab` } });

  const lab = await a1Tool("snapshot", { max_chars: 0, max_items: 40, sections: ["interactive", "widgets"] });
  const tabs = lab.widgets.filter((widget) => widget.role === "tab");
  assert(tabs.length === 3, `snapshot 没有列出 role=tab 组件：${JSON.stringify(lab.widgets)}`);
  // 只点名的分区有内容，其余为空
  assert(
    lab.links.length === 0 && lab.buttons.length === 0 && lab.text === "" && lab.interactive.length > 0,
    `sections 裁剪不符合预期：links=${lab.links.length} interactive=${lab.interactive.length}`,
  );
  const link = lab.interactive.find((item) => item.selector === "#popup-link");
  assert(link, "interactive 里没有 #popup-link");
  assert(
    Number.isInteger(link.rect.left) &&
      Number.isInteger(link.rect.top) &&
      link.rect.top < link.rect.y && link.rect.y < link.rect.top + link.rect.height &&
      link.rect.left < link.rect.x && link.rect.x < link.rect.left + link.rect.width,
    `interactive.rect 的中心点/左上角口径不对：${JSON.stringify(link.rect)}`,
  );
  const badSections = await sessionCall(leaseA, a1, a1Path("/tools/snapshot"), {
    method: "POST",
    body: { sections: ["iframes"] },
  });
  assert(badSections.status === 400, `未知 snapshot 分区应 400：${badSections.status}`);

  await a1Tool("click", { selector: "#tab-2" });
  assert((await attribute("#tab-2", "aria-selected")) === "true", "点击 role=tab 没有切换选中态");

  await a1Tool("click", { selector: "#type-target" });
  await a1Tool("type", { text: "ab\n中" });
  await a1Tool("press", { key: "ArrowDown" });
  await a1Tool("press", { key: "Enter", modifiers: 2 });
  assert((await attribute("#type-target", "data-value")) === "ab中", `逐字键入结果不对：${await attribute("#type-target", "data-value")}`);
  const typed = JSON.parse((await attribute("#type-target", "data-keys")) ?? "[]");
  assert(
    typed.some(([key, code]) => key === "Enter" && code === 13) &&
      typed.some(([key, code]) => key === "ArrowDown" && code === 40),
    `命名键的键码不对：${JSON.stringify(typed)}`,
  );

  const denied = await a1Tool("click", { selector: "#popup-link" });
  assert(
    denied.popup && denied.popup.adopted === false && denied.popup.url.endsWith("/lab?popup=1"),
    `被拦下的弹窗没有带回目标地址：${JSON.stringify(denied.popup)}`,
  );
  assert(!(await sessionCall(leaseA, a1, a1Path("/observe?mode=light&max_chars=0"))).json.url.includes("popup=1"), "默认模式下页面不该被弹窗带走");

  const eventPage = await a1Tool("events", { after: 0, limit: 5 });
  // 这个会话的事件还没写满环形缓冲：读的人一条都没漏
  assert(
    eventPage.events.length === 5 && eventPage.next_after === 5 && eventPage.dropped === 0,
    `事件分页的游标/断档数不对：${JSON.stringify({ next: eventPage.next_after, dropped: eventPage.dropped })}`,
  );
  const tail = await a1Tool("events", { after: eventPage.next_after, limit: 200 });
  assert(tail.events.length > 0 && tail.events[0].seq === eventPage.next_after + 1, "事件游标翻页没有接上");
  const eventsLog = await readFile(a1.events_log, "utf8");
  assert(eventsLog.includes('"session.created"') && eventsLog.includes('"action.completed"'), "事件没有落到 events_log");

  // 指定落点：只滚那个内部滚动容器，页面本身不动
  const scroller = (await a1Tool("extract", { selector: "#scroller", mode: "rect", all: false })).matches[0].rect;
  await a1Tool("scroll", { dy: 300, x: Math.round(scroller.x), y: Math.round(scroller.y) });
  assert(Number(await attribute("#scroller", "data-scroll-top")) > 0, "指定落点的滚轮没有滚动内部容器");
  const atTop = await a1Tool("snapshot", { max_chars: 0, max_items: 1, sections: ["headings"] });
  assert(atTop.scroll.y === 0, `滚内部容器时页面被带着滚了：scroll.y=${atTop.scroll.y}`);

  // 滚轮默认打在视口中心：滚的是主内容区，固定侧栏不动
  await a1Tool("scroll", { dy: 600 });
  const scrolled = await a1Tool("snapshot", { max_chars: 0, max_items: 1, sections: ["headings"] });
  assert(scrolled.scroll.y >= 500, `默认滚轮没有滚动主内容区：scroll.y=${scrolled.scroll.y}`);
  assert((await attribute("#side", "data-scroll-top")) === "0", `默认滚轮滚到了固定侧栏上：${await attribute("#side", "data-scroll-top")}`);

  // adopt 模式：同一个链接，弹窗地址在当前页面打开
  const adopter = (
    await leaseCall(leaseA, "/v1/sessions", {
      method: "POST",
      body: { name: "adopt", width: 1280, height: 800, popup: "adopt" },
    })
  ).json;
  await sessionCall(leaseA, adopter, `/v1/sessions/${adopter.session_id}/navigate`, { method: "POST", body: { url: `${loginBase}/lab` } });
  const adopted = await sessionCall(leaseA, adopter, `/v1/sessions/${adopter.session_id}/tools/click`, {
    method: "POST",
    body: { selector: "#popup-link" },
  });
  assert(adopted.status === 200 && adopted.json.result.popup?.adopted === true, `adopt 模式没有接管弹窗：${adopted.text}`);
  const adoptedUrl = (await sessionCall(leaseA, adopter, `/v1/sessions/${adopter.session_id}/observe?mode=light&max_chars=0`)).json.url;
  assert(adoptedUrl.includes("popup=1"), `adopt 模式下页面没有打开弹窗地址：${adoptedUrl}`);
  await sessionCall(leaseA, adopter, `/v1/sessions/${adopter.session_id}/tools/close`, { method: "POST", body: {} });

  // --- iframe：同源、跨域（独立进程）、嵌套三种都能读到内容，并能在指定 iframe 里点击、输入、断言、滚动 ---
  const { writeFile } = await import("node:fs/promises");
  const uploadDir = await mkdtemp(path.join(os.tmpdir(), "malo-smoke-upload-"));
  const uploadPath = path.join(uploadDir, "frame-upload.txt");
  await writeFile(uploadPath, "from smoke");
  await sessionCall(leaseA, a1, a1Path("/navigate"), { method: "POST", body: { url: `${loginBase}/host` } });
  const host = await a1Tool("snapshot", { max_chars: 200, max_items: 30, frame_depth: 2 });
  assert(host.text.includes("host page"), "host 页面内容不对");
  const summary = host.frames.map((frame) => [frame.index, frame.parent, frame.url, frame.rect.left, frame.rect.top]);
  assert(
    summary.length === 3 &&
      summary[0][1] === null && summary[0][3] === 100 && summary[0][4] === 50 && summary[0][2].endsWith("/child?who=same") &&
      summary[1][1] === 0 && summary[1][3] === 140 && summary[1][4] === 200 && summary[1][2].endsWith("/grand") &&
      summary[2][1] === null && summary[2][3] === 500 && summary[2][4] === 300 && summary[2][2].startsWith("http://localhost:"),
    `iframe 列表/坐标换算不对：${JSON.stringify(summary)}`,
  );
  assert(host.frames[0].content?.text.includes("child same"), `同源 iframe 的内容没读到：${host.frames[0].content_error}`);
  assert(host.frames[0].content?.buttons.some((button) => button.text === "inner"), "同源 iframe 内容里没有按钮");
  assert(host.frames[0].content?.widgets.some((widget) => widget.role === "tab"), "iframe 内容里没有 role 组件");
  assert(host.frames[0].content?.frames.map((frame) => frame.index).join(",") === "1", "嵌套 iframe 的子框架列表编号不对");
  assert(host.frames[1].content?.text.includes("grand content"), `嵌套 iframe 的内容没读到：${host.frames[1].content_error}`);
  assert(host.frames[2].content?.text.includes("child cross"), `跨域 iframe 的内容没读到：${host.frames[2].content_error}`);
  const listed = await a1Tool("snapshot", { max_chars: 0, max_items: 1, frame_depth: 0 });
  assert(listed.frames.length === 3 && listed.frames.every((frame) => frame.content === undefined), "frame_depth=0 应只列出不读内容");

  await a1Tool("click", { selector: "#b", frame: 2, frame_url: "localhost" });
  assert((await a1Tool("extract", { selector: "title", mode: "text", frame: 2 })).matches[0].text === "clicked", "跨域 iframe 里的点击没生效");
  await a1Tool("click", { selector: "#g", frame: 1 });
  assert((await a1Tool("extract", { selector: "title", mode: "text", frame: 1 })).matches[0].text === "grand-clicked", "嵌套 iframe 里的点击没生效");
  await a1Tool("fill", { selector: "#i", frame: 0, text: "hello frame" });
  assert((await a1Tool("extract", { selector: "#i", mode: "text", frame: 0 })).matches[0].text === "hello frame", "同源 iframe 里的 fill 没落地");
  assert((await a1Tool("assert", { text: "child cross", frame: 2 })).ok === true, "iframe 里的断言没通过");

  // iframe 里的 rect 已换算到顶层坐标：#b 在跨域 iframe 内 (20,30,80x30)，iframe 原点 (500,300)
  const inFrame = (await a1Tool("extract", { selector: "#b", mode: "rect", frame: 2 })).matches[0].rect;
  assert(Math.abs(inFrame.x - 560) <= 1 && Math.abs(inFrame.y - 345) <= 1, `iframe 内 rect 没换算到顶层坐标：${JSON.stringify(inFrame)}`);

  // 滚轮落在 iframe 中心：滚的是 iframe 里的页面，外层页面不动
  await a1Tool("scroll", { dy: 400, frame: 2 });
  const frameScroll = await a1Tool("extract", { selector: "html", mode: "attributes", attributes: ["data-scroll-y"], frame: 2 });
  assert(frameScroll.matches[0].attributes["data-scroll-y"] === "400", `iframe 里的滚动没生效：${JSON.stringify(frameScroll.matches[0].attributes)}`);
  assert((await a1Tool("snapshot", { max_chars: 0, max_items: 1, sections: ["headings"] })).scroll.y === 0, "滚 iframe 时外层页面被带着滚了");

  // 文件上传：同源 iframe 可以，跨域 iframe 明确拒绝
  await a1Tool("upload_file", { selector: "#f", frame: 0, files: [uploadPath] });
  assert(
    (await a1Tool("extract", { selector: "#file-name", mode: "text", frame: 0 })).matches[0].text === "frame-upload.txt",
    "同源 iframe 里的文件上传没生效",
  );
  const crossUpload = await sessionCall(leaseA, a1, a1Path("/tools/upload_file"), {
    method: "POST",
    body: { selector: "#f", frame: 2, files: [uploadPath] },
  });
  assert(crossUpload.status === 400 && crossUpload.text.includes("跨域"), `跨域 iframe 的上传应被拒绝：${crossUpload.status} ${crossUpload.text.slice(0, 200)}`);
  await rm(uploadDir, { recursive: true, force: true });

  // 序号无效、URL 保险不匹配、给不支持 frame 的动作传 frame：都是明确的 400
  for (const [tool, body, needle] of [
    ["click", { selector: "#b", frame: 9 }, "找不到第 9 个 iframe"],
    ["click", { selector: "#b", frame: 2, frame_url: "127.0.0.1" }, "页面变了"],
    ["press", { key: "Enter", frame: 0 }, "不接受 frame"],
    ["extract", { selector: "#b", frame: -1 }, "frame 必须是"],
  ]) {
    const refused = await sessionCall(leaseA, a1, a1Path(`/tools/${tool}`), { method: "POST", body });
    assert(refused.status === 400 && refused.text.includes(needle), `${tool} ${JSON.stringify(body)} 应被拒绝：${refused.status} ${refused.text.slice(0, 200)}`);
  }

  const loginUrl = `${loginBase}/login`;
  const b1Path = (path) => `/v1/sessions/${b1.session_id}${path}`;

  await sessionCall(leaseB, b1, b1Path("/navigate"), { method: "POST", body: { url: loginUrl } });
  const goodLogin = await sessionCall(leaseB, b1, b1Path("/tools/login"), {
    method: "POST",
    body: { mode: "password", username: "demo", password: "secret" },
  });
  assert(goodLogin.status === 200, `账号密码登录失败：${goodLogin.status} ${goodLogin.text}`);
  assert(goodLogin.json.result.ok === true, `账号密码登录未通过：${goodLogin.json.result.reason}`);
  assert(goodLogin.json.result.final_url.includes("/signed-in"), "账号密码登录后没有进入成功页");
  assert(!goodLogin.text.includes("secret"), "login 响应回显了密码");

  await sessionCall(leaseB, b1, b1Path("/navigate"), { method: "POST", body: { url: loginUrl } });
  const badLogin = await sessionCall(leaseB, b1, b1Path("/tools/login"), {
    method: "POST",
    body: { mode: "password", username: "demo", password: "wrong-secret" },
  });
  assert(badLogin.status === 200, `错误凭据登录请求失败：${badLogin.status} ${badLogin.text}`);
  assert(badLogin.json.result.ok === false, "错误凭据被判成登录成功");
  assert(badLogin.json.result.reason === "login_error", `错误凭据原因不对：${badLogin.json.result.reason}`);
  assert(!badLogin.text.includes("wrong-secret"), "错误凭据响应回显了密码");

  // --- 服务端判定的登录：错误凭据由服务端重新渲染出报错，同一页面用对凭据重试必须判成功 ---
  // 点了提交、导航提交之前，页面上还是那一句 "Invalid credentials"；把它当成这次提交的报错就会误判成失败
  const postLoginUrl = `${loginBase}/post-login`;
  await sessionCall(leaseB, b1, b1Path("/navigate"), { method: "POST", body: { url: postLoginUrl } });
  const wrongPostLogin = await sessionCall(leaseB, b1, b1Path("/tools/login"), {
    method: "POST",
    body: { mode: "password", username: "demo", password: "wrong-secret" },
  });
  assert(
    wrongPostLogin.status === 200 &&
      wrongPostLogin.json.result.ok === false &&
      wrongPostLogin.json.result.reason === "login_error",
    `服务端判定的错误凭据原因不对：${wrongPostLogin.status} ${wrongPostLogin.text.slice(0, 300)}`,
  );
  const retryLogin = await sessionCall(leaseB, b1, b1Path("/tools/login"), {
    method: "POST",
    body: { mode: "password", username: "demo", password: "secret" },
  });
  assert(retryLogin.status === 200, `同页重试登录请求失败：${retryLogin.status} ${retryLogin.text}`);
  assert(
    retryLogin.json.result.ok === true && retryLogin.json.result.reason === "success",
    `同页重试登录被判成失败：reason=${retryLogin.json.result.reason}（final_url ${retryLogin.json.result.final_url}）`,
  );
  assert(retryLogin.json.result.final_url.includes("/signed-in"), "同页重试登录后没有进入成功页");
  assert(!retryLogin.text.includes("secret"), "同页重试登录的响应回显了密码");

  // --- 动作瞬间失败、页面正在提交导航：失败截图可能永远不返回，请求必须带着原错误在时限内回来 ---
  await sessionCall(leaseB, b1, b1Path("/navigate"), { method: "POST", body: { url: postLoginUrl } });
  const boundedStepsStarted = Date.now();
  const boundedSteps = await within(
    15_000,
    "失败步骤的失败截图把整批请求挂住了：15000ms 内没有返回",
    () =>
      sessionCall(leaseB, b1, b1Path("/tools/run_steps"), {
        method: "POST",
        body: {
          steps: [
            { type: "fill", selector: "#username", text: "demo" },
            { type: "fill", selector: "#password", text: "secret" },
            { type: "click", selector: "#submit" },
            { type: "wait_for", selector: "#x", timeout_ms: 120001 },
          ],
        },
      }),
  );
  const boundedStepsMs = Date.now() - boundedStepsStarted;
  assert(boundedSteps.status === 200, `run_steps 请求失败：${boundedSteps.status} ${boundedSteps.text}`);
  const boundedFailedStep = boundedSteps.json.result.steps[3];
  assert(
    boundedSteps.json.result.failed_step === 3 &&
      boundedFailedStep.ok === false &&
      boundedFailedStep.error.code === "E_UNSUPPORTED" &&
      boundedFailedStep.error.message.includes("0-120000"),
    `失败步骤没有带回真正的原因：${JSON.stringify(boundedFailedStep.error)}`,
  );
  // 截图拿不到就如实不带路径；这个会话之后的截图照常可用
  const afterBoundedFailure = await sessionCall(
    leaseB,
    b1,
    `/v1/sessions/${b1.session_id}/observe?mode=screenshot&max_chars=200`,
  );
  assert(
    afterBoundedFailure.status === 200 &&
      Buffer.from(afterBoundedFailure.json.screenshot.base64, "base64").length > 5_000,
    `失败步骤之后会话的截图不正常：${afterBoundedFailure.status}`,
  );

  await sessionCall(leaseB, b1, b1Path("/navigate"), { method: "POST", body: { url: loginUrl } });
  const typedSecret = "hunter2-smoke-secret";
  await sessionCall(leaseB, b1, b1Path("/tools/fill"), {
    method: "POST",
    body: { selector: "#password", text: typedSecret },
  });
  const loginSnapshot = await sessionCall(leaseB, b1, b1Path("/tools/snapshot"), {
    method: "POST",
    body: { max_chars: 4000, max_items: 80 },
  });
  assert(loginSnapshot.status === 200, `登录页 snapshot 失败：${loginSnapshot.status} ${loginSnapshot.text}`);
  assert(
    loginSnapshot.json.result.inputs.some((input) => input.sensitive === true),
    "snapshot 没有标记密码输入框",
  );
  assert(!loginSnapshot.text.includes(typedSecret), "snapshot 泄露了密码框内容");
  const loginExtract = await sessionCall(leaseB, b1, b1Path("/tools/extract"), {
    method: "POST",
    body: { selector: "#password", mode: "text", all: false },
  });
  assert(
    loginExtract.status === 200 && loginExtract.json?.result?.matches?.[0]?.text === "[redacted]",
    `extract 没有脱敏密码框（status=${loginExtract.status}）`,
  );
  assert(!loginExtract.text.includes(typedSecret), "extract 泄露了密码框内容");
  // 登录页已把输入写回 value 属性：html 与 attributes 两个模式同样不能带出密码
  for (const body of [
    { selector: "#password", mode: "html", all: false },
    { selector: "#password", mode: "attributes", attributes: ["value"], all: false },
    { selector: "#login", mode: "html", all: false },
  ]) {
    const reflected = await sessionCall(leaseB, b1, b1Path("/tools/extract"), { method: "POST", body });
    assert(
      reflected.status === 200 &&
        reflected.text.includes("[redacted]") &&
        !reflected.text.includes(typedSecret),
      `extract 的 ${body.mode} 模式没有脱敏密码框（status=${reflected.status}）`,
    );
  }

  // --- watch：默认 daemon 拒绝 focus=true；show 显示、再收起，事件留痕但没有人机信号 ---
  const focusRefused = await sessionCall(leaseB, b1, b1Path("/tools/watch"), {
    method: "POST",
    body: { show: true, focus: true },
  });
  assert(
    focusRefused.status === 400 && focusRefused.text.includes("--allow-focus"),
    `默认 daemon 不该接受 focus=true：${focusRefused.status} ${focusRefused.text}`,
  );

  const watched = await sessionCall(leaseB, b1, b1Path("/tools/watch"), {
    method: "POST",
    body: { show: true, focus: false },
  });
  assert(watched.status === 200, `watch 失败：${watched.status} ${watched.text}`);
  assert(watched.json.result.visible === true, "watch 没有把窗口显示出来");
  assert(watched.json.result.window === "shown", "watch 结果没有回报 shown");

  const watchedHidden = await sessionCall(leaseB, b1, b1Path("/tools/watch"), {
    method: "POST",
    body: { show: false },
  });
  assert(
    watchedHidden.status === 200 &&
      watchedHidden.json.result.visible === false &&
      watchedHidden.json.result.window === "hidden",
    `watch 收起失败：${watchedHidden.status} ${watchedHidden.text}`,
  );

  // --- 信号已删：wait_for 不再认 human，login 拒绝 watch 模式与遗留显示参数 ---
  const removedHuman = await sessionCall(leaseB, b1, b1Path("/tools/wait_for"), {
    method: "POST",
    body: { human: true },
  });
  assert(
    removedHuman.status === 400 &&
      removedHuman.json?.error?.code === "E_UNSUPPORTED" &&
      removedHuman.text.includes("selector 或 text"),
    `wait_for 的 human 条件已删除，应 400：${removedHuman.status} ${removedHuman.text}`,
  );
  const removedWatchLogin = await sessionCall(leaseB, b1, b1Path("/tools/login"), {
    method: "POST",
    body: { mode: "watch", timeout_ms: 180_000 },
  });
  assert(
    removedWatchLogin.status === 400 &&
      removedWatchLogin.json?.error?.code === "E_BAD_REQUEST" &&
      removedWatchLogin.text.includes("watch 工具"),
    `login 的 watch 模式已删除，应 400 并指向 watch 工具：${removedWatchLogin.status} ${removedWatchLogin.text}`,
  );

  // --- 导入必须显式给 domains；prune 默认只预览不删 ---
  const importNoDomains = await leaseCall(leaseB, "/v1/profiles/work/import", {
    method: "POST",
    body: { cdp_url: "http://127.0.0.1:9223" },
  });
  assert(
    importNoDomains.status === 400 && importNoDomains.text.includes("domains"),
    `不给 domains 的导入应 400：${importNoDomains.status} ${importNoDomains.text}`,
  );
  const prunePreview = await leaseCall(leaseB, "/v1/profiles/prune", {
    method: "POST",
    body: { min_idle_days: 14 },
  });
  assert(
    prunePreview.status === 200 && prunePreview.json.apply === false && prunePreview.json.removed.length === 0,
    `prune 预览失败：${prunePreview.status} ${prunePreview.text}`,
  );

  const loginEvents = (await sessionCall(leaseB, b1, `/v1/sessions/${b1.session_id}/events?after=0`))
    .json;
  assert(
    !JSON.stringify(loginEvents).includes(typedSecret) && !JSON.stringify(loginEvents).includes("wrong-secret"),
    "事件流泄露了凭据",
  );
  // 事件流里没有人工信号的痕迹（watch 开合与 window.closed 是窗口状态，仍然合法）
  for (const event of loginEvents.events) {
    assert(
      !event.type.startsWith("human."),
      `事件流里出现了已删除的人机信号事件：${event.type}`,
    );
  }
  assert(
    loginEvents.events.some((event) => event.type === "watch.shown") &&
      loginEvents.events.some((event) => event.type === "watch.hidden"),
    "watch 开合没有留事件：watch.shown / watch.hidden 缺失",
  );

  const profileName = "smoke-work";
  const createProfiledSession = async (name) =>
    (
      await leaseCall(leaseB, "/v1/sessions", {
        method: "POST",
        body: { name, width: 1280, height: 800, profile: profileName },
      })
    ).json;

  const profiled = await createProfiledSession("profile-login");
  assert(profiled?.profile === profileName, "profile session 没有绑定 profile");
  await sessionCall(leaseB, profiled, `/v1/sessions/${profiled.session_id}/navigate`, {
    method: "POST",
    body: { url: `${loginBase}/login?persist=1` },
  });
  const profiledLogin = await sessionCall(
    leaseB,
    profiled,
    `/v1/sessions/${profiled.session_id}/tools/login`,
    { method: "POST", body: { mode: "password", username: "demo", password: "secret" } },
  );
  assert(profiledLogin.json.result.ok === true, `profile 登录失败：${profiledLogin.json.result.reason}`);
  assert(profiledLogin.json.result.profile === profileName, "login 结果没有回传 profile");

  const lockedProfile = await leaseCall(leaseB, `/v1/profiles/${profileName}`, { method: "DELETE" });
  assert(lockedProfile.status === 409, `占用中的 profile 未被拒绝：${lockedProfile.status}`);

  await sessionCall(leaseB, profiled, `/v1/sessions/${profiled.session_id}/tools/close`, {
    method: "POST",
    body: {},
  });

  const profiledAgain = await createProfiledSession("profile-login-2");
  await sessionCall(leaseB, profiledAgain, `/v1/sessions/${profiledAgain.session_id}/navigate`, {
    method: "POST",
    body: { url: `${loginBase}/login?persist=1` },
  });
  const restored = (
    await sessionCall(leaseB, profiledAgain, `/v1/sessions/${profiledAgain.session_id}/observe?mode=light`)
  ).json;
  assert(restored.url.includes("restored=1"), `profile 没有恢复登录态：${restored.url}`);

  const anonymous = (
    await leaseCall(leaseB, "/v1/sessions", { method: "POST", body: { name: "anonymous" } })
  ).json;
  await sessionCall(leaseB, anonymous, `/v1/sessions/${anonymous.session_id}/navigate`, {
    method: "POST",
    body: { url: `${loginBase}/login?persist=1` },
  });
  const anonymousState = (
    await sessionCall(leaseB, anonymous, `/v1/sessions/${anonymous.session_id}/observe?mode=light`)
  ).json;
  assert(!anonymousState.url.includes("restored=1"), "匿名 session 复用了 profile 的登录态");

  const profiles = (await leaseCall(leaseB, "/v1/profiles")).json;
  assert(
    profiles.profiles.some((item) => item.name === profileName && item.active_sessions >= 1),
    "profile 列表缺少活动会话",
  );

  await sessionCall(leaseB, profiledAgain, `/v1/sessions/${profiledAgain.session_id}/tools/close`, {
    method: "POST",
    body: {},
  });
  const clearedProfile = await leaseCall(leaseB, `/v1/profiles/${profileName}`, { method: "DELETE" });
  assert(clearedProfile.status === 200, `清理 profile 失败：${clearedProfile.status} ${clearedProfile.text}`);
  assert(clearedProfile.json.profile === profileName, "清理 profile 没有回传名称");

  const leaseState = (await leaseCall(leaseA, "/v1/state")).json;
  assert(leaseState.sessions.length === 2, "lease A 的 session 列表不完整");

  const closed = await sessionCall(leaseA, a2, `/v1/sessions/${a2.session_id}/tools/close`, {
    method: "POST",
    body: {},
  });
  assert(closed.status === 200, "关闭 session 失败");
  const gone = await sessionCall(leaseA, a2, `/v1/sessions/${a2.session_id}`);
  assert(gone.status === 404, `已关闭 session 仍可访问：${gone.status}`);

  const portB = Number(new URL(leaseB.endpoint).port);
  const releasedB = await brokerCall(broker, `/v1/leases/${leaseB.lease_id}`, { method: "DELETE" });
  assert(releasedB.status === 200, "释放 lease B 失败");
  let bAlive = true;
  try {
    await fetch(`${leaseB.endpoint}/health`, { signal: AbortSignal.timeout(800) });
  } catch {
    bAlive = false;
  }
  assert(!bAlive, "释放 lease 后端口仍在应答");

  const portA = Number(new URL(leaseA.endpoint).port);
  const releasedA = await brokerCall(broker, `/v1/leases/${leaseA.lease_id}`, { method: "DELETE" });
  assert(releasedA.status === 200, "释放 lease A 失败");
  const finalState = (await brokerCall(broker, "/v1/state")).json;
  assert(finalState.leases.length === 0, "释放后仍有 lease 残留");
  assert(!finalState.ports.used.includes(portA), "lease A 端口未归还端口池");
  assert(!finalState.ports.used.includes(portB), "lease B 端口未归还端口池");

  await new Promise((resolve) => loginServer.close(resolve));

  console.log(
    JSON.stringify(
      {
        status: "passed",
        broker: broker.endpoint,
        leases: [leaseA.lease_id, leaseB.lease_id],
        sessions: [a1.session_id, a2.session_id, b1.session_id],
        tools: tools.tools.map((tool) => tool.name),
        snapshot: {
          headings: snapshot.json.result.headings.length,
          buttons: snapshot.json.result.buttons.length,
          inputs: snapshot.json.result.inputs.length,
        },
        screenshot_bytes: png.length,
        login: {
          password_ok: goodLogin.json.result.ok,
          wrong_password_reason: badLogin.json.result.reason,
          same_page_retry_ok: retryLogin.json.result.ok,
        },
        failing_step_after_click: {
          ms: boundedStepsMs,
          failure_screenshot: boundedFailedStep.error.details?.screenshotPath ?? null,
        },
        profile: {
          name: profileName,
          restored: restored.url.includes("restored=1"),
          anonymous_isolated: !anonymousState.url.includes("restored=1"),
        },
        ports: { a: portA, b: portB },
        final_ports: finalState.ports,
      },
      null,
      2,
    ),
  );
}

async function main() {
  if (explicitBrokerFile) {
    await runSmoke(explicitBrokerFile);
    return;
  }
  const isolated = await startIsolatedDaemon();
  try {
    await runSmoke(isolated.brokerFile);
  } catch (error) {
    error.message += `\n--- 隔离 daemon 日志尾 ---\n${isolated.log().slice(-4000)}`;
    throw error;
  } finally {
    await isolated.stop();
  }
}

await main();
