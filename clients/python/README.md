# Python client

`malo_client.py` — zero-dependency (stdlib only) transport client for the malo
daemon: on-demand daemon spawn, lease acquire/release with a background
heartbeat, profile-backed sessions, tool calls, capability checks, and the
profile login import (`import_profile_login`).

```python
from malo_client import acquire_lease, import_profile_login

with acquire_lease("my-agent") as lease:
    import_profile_login(lease, "work", "http://127.0.0.1:9223", domains=["example.com"])
    with lease.new_session("work", profile="work") as s:
        s.call("navigate", {"url": "https://example.com"})
        print(s.call("snapshot", {"max_chars": 4000}))
```

- **Heartbeat is built in.** `acquire_lease` starts a daemon thread that renews
  the lease every third of its TTL and stops on `release()`; pass
  `heartbeat=False` to call `lease.heartbeat()` yourself. A lease whose
  heartbeat failed is reported as lost on the next call (including
  `session.call(...)`) instead of surfacing as a confusing connection error.
- **Holder tracking is on by default and can be switched off.** `acquire_lease` sends this
  process's pid as `holder_pid`, so the daemon releases the lease and its windows seconds
  after the process exits. A caller whose session must outlive the process — a driver that
  runs one command per process and re-attaches from saved lease credentials — passes
  `track_holder=False`: the request leaves `holder_pid` out and the lease falls back to the
  TTL (a window shown to a human keeps the daemon's visible grace). Such a caller must close
  its sessions and `release()` itself, because a forgotten window now lingers until the TTL
  or the grace runs out. `open_session` also accepts `track_holder`, `popup` and
  `permissions` (forwarded to `acquire_lease` / `new_session`). Within one process, repeated
  calls for the same `agent_id` return the same lease, and the latest call decides whether
  the process is tracked.
- **Timeouts follow the daemon.** `session.call` waits as long as the daemon may
  take for that tool (`login`, `navigate`, `wait_for`, `assert`, `sleep` and
  `run_steps` follow their requested durations plus headroom). A
  read timeout is reported as a timeout, not as "cannot connect".
- **Debug port is opt-in and unauthenticated.** Pass `debug_port=` to
  `open_session` / `ensure_daemon` only when a Playwright `connect_over_cdp`
  workflow needs it. Any local process that reaches that port can drive every
  session and logged-in profile in the daemon.
- **Version skew.** When the repo is newer than the running daemon and the
  daemon has no leases, `ensure_daemon` restarts it so the new build takes
  effect; while leases exist it refuses and names the agents that hold them.
- **Daemon flags.** `daemon_args=[...]` or the `MALO_DAEMON_ARGS` environment
  variable add flags at cold start (for example `--proxy-server=...`); an
  already running daemon is reused as is. `--mode`, `--data-dir` and
  `--daemon-port` are managed by the client and are refused with a
  `ValueError` when passed this way (`--data-dir` is the directory
  `broker_file` lives in).
- **Import scope is explicit.** `import_profile_login` requires `domains`.
- The library logs to stderr. `broker_file=` points the client at another data
  directory's daemon. Start that daemon by hand first, with its own port (see
  "每个消费方用独立 data-dir" in `docs/malo-browser.md`): the client finds a daemon
  through its broker file and, when it has to spawn one itself, only uses the default
  port (or the port that same broker file last recorded). If the broker file carries
  no token while its port is already taken — usually the shared daemon — the client
  refuses: it never adopts that daemon and cannot start a separate one on another
  port itself.
- **Spawning names what is missing.** The `electron` npm package downloads its binary on
  first `require`, not on `npm install`, and the client reads
  `node_modules/electron/path.txt` directly. Each missing piece is reported with the
  command that fixes it: no dependencies → `npm install`; binary not downloaded →
  `npx install-electron`; no build output → `npm run build`.
- Drop the file into any project (or import it from an installed plugin copy) to
  talk to a running daemon; auto-spawn resolves the repo root from `MALO_REPO` if
  set, otherwise from the file's own location, so setting `MALO_REPO=/path/to/malo-browser`
  lets a plugin copy spawn the daemon automatically as well.

Tests: `npm run test:client` (offline, stdlib `unittest`; Python 3.9 or newer, verified
with 3.9 and 3.14).
