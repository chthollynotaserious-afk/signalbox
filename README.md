# signalbox

**English** | [简体中文](README.zh-CN.md)

> *Every track is already laid. Every switch is interlocked.*

A zero-dependency, local-first CLI dispatcher that routes work across the first-party subscription CLIs you are already signed into—no metered cloud API gateway, no third-party runtime, and no path left open to silent overage billing.

A railway signal box does not drive trains. It governs occupancy, throws points in fixed sequence, and holds the aspect at red whenever the state of the line is unverified. `signalbox` applies the same mechanical interlocking to local agent processes: your controller pipes one UTF-8 JSON request on `stdin`, and `signalbox` dispatches it onto logged-in first-party CLIs (`claude`, `agy`, and a local controller such as Codex), enforcing cross-process concurrency, worktree write isolation, and fail-closed billing locks before returning one JSON receipt on `stdout`.

---

## Why signalbox

`signalbox` operates strictly at the local OS process layer with zero third-party dependencies—pure Node.js built-ins (`node:fs`, `node:os`, `node:path`, `node:crypto`, `node:child_process`, `node:util`) and no `npm install`. It exists for deterministic routing and billing containment over existing subscriptions, not to replicate the tools around it:

- **Not an API gateway (e.g., LiteLLM).** Gateways proxy HTTP calls behind metered API keys across cloud endpoints. `signalbox` consumes no API keys and routes through no billing proxy; it spawns local OS subprocesses against first-party CLI sessions already authenticated on the machine.
- **Not a multi-agent SDK (e.g., CrewAI, LangGraph).** Orchestration frameworks assemble in-process agent graphs, memory layers, and prompt chains inside heavy dependency trees. `signalbox` exposes a single `stdin`/`stdout` JSON boundary and leaves planning, prompting, and second-evidence acceptance to your local controller.
- **Not an interactive tmux wrapper (e.g., claude-squad).** Terminal multiplexers arrange live human-operated CLI panes. `signalbox` is non-interactive and deterministic: built for programmatic routing, cross-process slot locking, detached worktree isolation, and fail-closed cost guardrails.

---

## The Interlocking

Every safeguard in `signalbox` is enforced as an OS-level lock, config assertion, or Git boundary before a child process is allowed to run.

### The Tablet — cross-process slot locking (`2+1+1`) and three-tier concurrency
On a single-line railway, no train enters a section without holding the physical tablet for that block. In `src/dispatch.cjs`, an atomic directory lock (`.state-lock`) and lease files under `~/.signalbox/state/leases/` enforce fixed cross-process top-level concurrency caps (`codex: 2`, `claude: 1`, `agy: 1`). Only the holder of a live lease enters a node; when every slot is occupied, the request falls back down the intent's routing chain.

Top-level slots pair with `subagent_policy` in `config/routing.json` to form three mutually exclusive concurrency tiers:

1. **Standard direct mode (`2 + 1 + 1`, or `2 + 2 + 2` in customized deployments)**: top-level OS sessions are governed directly by slot leases, with `subagent_policy: { "mode": "capped", "max_per_session": 0, "allow_unbounded": false }` instructing external CLIs not to spawn internal subagents.
2. **Controlled subagent mode (`2 + 1(+1) + 1(+1)`, default)**: each external node keeps one top-level session slot and may spawn at most one internal subagent (`subagent_policy: { "mode": "capped", "max_per_session": 1, "allow_unbounded": false }`).
3. **Custom unbounded / burn mode (`unbounded`)**: explicitly lifts the internal subagent cap hint for high-headroom subscription burn (`"mode": "unbounded"`, `"allow_unbounded": true`), recording `"subagent_guard": "bypassed"` in the trace log. Setting `"mode": "unbounded"` without `"allow_unbounded": true` fails closed (`unsafe_subagent_policy`). Top-level slot locks (`The Tablet`), fail-closed billing locks (`Deadman's Handle`), and process-tree cleanup (`Red Aspect`) remain mandatory in every mode.

For automated controller loops, `orchestrator_rate_limit` in `config/routing.json` (enabled in the example config; 30 per hour) caps live dispatches per sliding 60-minute window via `~/.signalbox/state/orchestrator-rate.json`, returning `status: "quota_guard_tripped"` before spawning if the hourly limit is reached.

**Known limits.** `subagent_policy` is a best-effort prompt hint, not a runtime-enforced cap (the trace records `subagent_guard: "hint:N"`). Custom `generic-cli` nodes are billing-unverified, and their detached worktree is Git isolation, not an OS sandbox; see the [Custom Nodes Guide](docs/CUSTOM-NODES.md). If the Claude usage panel cannot be read, the quota is treated as unknown and the run proceeds unless `nodes.claude.unknown_quota` is set to `block`.

### Deadman's Handle — fail-closed billing guardrails
A deadman's handle cuts power the instant deliberate operator confirmation is absent. Whenever first-party subscription routing cannot be proved, `signalbox` refuses to spawn:

- **`src/drivers/claude-cli.cjs`**: verifies a first-party `claude.ai` Pro session via `auth status --json`, rejects API keys, injected auth tokens, third-party proxies, gateways, cloud providers, and managed policy overrides, pins safe-mode environment variables (`DISABLE_EXTRA_USAGE_COMMAND=1`, `CLAUDE_CODE_MAX_RETRIES=0`), strips tools to read-only while redacting credentials in output, and blocks before spawning unless `--credits-off-confirmed` is passed explicitly.
- **`src/drivers/agy-cli.cjs`**: rejects explicit cloud-provider or Google Cloud project configuration, verifies `/usage` subscription quota before inference, and writes an ephemeral per-run session config hard-coding `useG1Credits: false`, `toolPermission: "strict"`, and `allowNonWorkspaceAccess: false` so a run cannot fall back to paid credits.
- **`src/drivers/generic-cli.cjs`**: declarative adapter for custom local CLIs (`config/nodes.custom.json`). Blocks before spawn whenever `command` or `args_template` contains `_UNVERIFIED_` placeholders, enforces `billing_guard.require_confirmed_flag: true` plus `--credits-off-confirmed`, strips pay-per-use API keys (`strip_env_keys`) from the child environment, locks execution to a fresh Git detached worktree, and supports `extract_last_fence` (see the [Custom Nodes Guide](docs/CUSTOM-NODES.md)).

### The Siding — detached worktree isolation and scope audit
The main line is never edited in place while a switch is open. External nodes (`claude`, `agy`) are strictly read-only. Any request with `require_write: true` is shunted off external nodes and handed back to the local controller inside a fresh Git detached worktree under `~/.signalbox/worktrees`. After marshaling and testing edits on the siding, the controller releases the lease with `--finish <lease_token>`. `signalbox` compares every changed and untracked file against `allowed_paths`; any modification outside scope trips `review_required` before anything joins the main line.

### Red Aspect — persistent cooldown and process-tree cleanup
When a node fails, hits a rate limit, or stalls past its deadline, the block drops to red. `src/dispatch.cjs` atomically records the outage window in `~/.signalbox/state/node-health.json`; during `cooldown_ms`, traffic bypasses the node and falls back along the chain. On timeout or oversized output, `signalbox` terminates the entire child process tree—`taskkill /T /F` on Windows, process-group `SIGKILL` (`-pid`) on Unix—so no orphaned process lingers to drain subscription quota. If tree termination cannot be verified, the lease stays quarantined and the node remains at red.

Every dispatch appends an audit record to `~/.signalbox/state/traces/YYYY-MM-DD.jsonl`. Any patch or conclusion returned by an external node remains unverified input until the local controller completes second-evidence acceptance against the source tree and real tests.

---

## Topology and Layout

```text
+--------------------+   JSON (--json-stdin)   +----------------------------------------+
|  Local Controller  | ----------------------> |       src/dispatch.cjs  (sigbox)       |
|  (e.g. Codex CLI)  | <---------------------- |  - config, scope & hourly rate limit   |
+--------------------+     Receipt (stdout)    |  - The Tablet: lease lock (2+1+1)      |
         |                                     |  - subagent_policy (capped/unbounded)  |
         | require_write: true                 |  - Red Aspect: cooldown, fallback &    |
         v                                     |    process-tree cleanup                |
+--------------------+                         +--------------------+-------------------+
|     The Siding     |                +-----------------------------+-----------------------------+
| Detached Worktree  |                |                             |                             |
|  (--finish audit)  |                v                             v                             v
+--------------------+  +--------------------------+  +--------------------------+  +--------------------------+
                        | drivers/claude-cli.cjs   |  | drivers/agy-cli.cjs      |  | drivers/generic-cli.cjs  |
                        | - first-party Pro check  |  | - useG1Credits: false    |  | - _UNVERIFIED_ hard block|
                        | - Deadman's Handle       |  | - /usage quota pre-check |  | - strip_env_keys guard   |
                        |   --credits-off-confirmed|  | - strict tool & workspace|  | - arg/stdin & last-fence |
                        | - redaction & read-only  |  |   isolation              |  | - detached worktree lock |
                        +--------------------------+  +--------------------------+  +--------------------------+
```

### Repository layout

```text
signalbox/
├── config/
│   ├── local.example.json                    # Template for local executable paths and runtime dirs
│   ├── nodes.custom.example.json             # Template for custom generic-cli nodes (_UNVERIFIED_ placeholders)
│   └── routing.example.json                  # Template for routing chains, timeouts, rate limit, and subagent policy
├── docs/
│   ├── COLLABORATION-GUIDE.example.md        # Multi-agent collaboration and acceptance rules (English)
│   ├── COLLABORATION-GUIDE.example.zh-CN.md  # Same template in Simplified Chinese
│   ├── CUSTOM-NODES.md                       # Custom CLI onboarding, --json-stdin, and rate-limit guide (English)
│   ├── CUSTOM-NODES.zh-CN.md                 # Same guide in Simplified Chinese
│   ├── USER-GUIDE.md                         # Terminal operations guide (English)
│   └── USER-GUIDE.zh-CN.md                   # Same guide in Simplified Chinese
├── src/
│   ├── dispatch.cjs                          # Entry point (leases, cooldown, worktree isolation, traces)
│   ├── patch.cjs                             # Patch Artifact helpers (extract and pre-screen a unified diff)
│   └── drivers/
│       ├── agy-cli.cjs                       # AGY CLI driver (ephemeral strict config, quota pre-check)
│       ├── claude-cli.cjs                    # Claude Code CLI driver (first-party Pro check, redaction)
│       └── generic-cli.cjs                   # Declarative generic-cli driver for verified custom nodes
├── tests/
│   └── dispatch.test.cjs                     # Fully offline contract and isolation test suite
├── .gitattributes
├── .gitignore
├── LICENSE                                   # MIT License
├── package.json                              # Package manifest (`signalbox-cli`); registers `sigbox`
├── README.md                                 # English
└── README.zh-CN.md                           # 简体中文
```

---

## Quick Start

New to `signalbox`? Start with the [User Guide](docs/USER-GUIDE.md) for the request contract, receipts, and refusal reasons, read the [Collaboration Guide](docs/COLLABORATION-GUIDE.example.md) for controller-side acceptance rules, or see the [Custom Nodes Guide](docs/CUSTOM-NODES.md) ([简体中文](docs/CUSTOM-NODES.zh-CN.md)) to onboard custom CLIs and `--json-stdin` automation loops.

### 1. Requirements

- **Node.js**: `>= 20.0.0` (uses `node --test` and `node:util` `parseArgs`)
- **Git**: used for detached worktree isolation and scope-diff auditing
- **First-party subscription CLIs** already logged in locally (enable only the nodes you use): `claude` / `agy`

### 2. Initialize configuration

```bash
cp config/routing.example.json config/routing.json
cp config/local.example.json config/local.json
```

> `config/routing.json`, `config/local.json`, and `config/nodes.custom.json` are listed in `.gitignore` and will not be committed accidentally.

Runtime state, leases, health records, traces, and worktrees default to `~/.signalbox/`. Edit `config/local.json` or override any path through environment variables:

| Variable | Description | Default |
| --- | --- | --- |
| `SIGNALBOX_ROUTING_CONFIG` | Path to the routing configuration file | `<repo>/config/routing.json` |
| `SIGNALBOX_LOCAL_CONFIG` | Path to the local paths configuration file | `<repo>/config/local.json` |
| `SIGNALBOX_CUSTOM_NODES_CONFIG` | Path to the custom `generic-cli` nodes configuration file | `<repo>/config/nodes.custom.json` |
| `SIGNALBOX_STATE_DIR` | Directory for leases, health state, and trace logs | `~/.signalbox/state` |
| `SIGNALBOX_WORKTREE_ROOT` | Root directory for write-task detached worktrees | `~/.signalbox/worktrees` |
| `SIGNALBOX_CLAUDE_BIN` | Claude CLI executable or command name | `claude` (or default local install path) |
| `SIGNALBOX_CLAUDE_CONFIG_DIR` | Claude configuration directory | `~/.claude` |
| `SIGNALBOX_CLAUDE_USAGE_HELPER` | Optional standalone script that parses the `/usage` panel | `null` |
| `SIGNALBOX_AGY_BIN` | AGY CLI executable or command name | `agy` (or default local install path) |
| `SIGNALBOX_AGY_SETTINGS_DIR` | AGY settings directory | `~/.gemini` |

### 3. Standard request and invocation

Pipe a UTF-8 JSON request to `src/dispatch.cjs` (or `sigbox --json-stdin`) on `stdin`:

```json
{
  "task_id": "review-001",
  "intent": "code_review",
  "allowed_paths": ["src/dispatch.cjs"],
  "context_payload": "Review the timeout and lock-release edge cases in the given source snippet.",
  "require_write": false
}
```

#### Bash / macOS / Linux

```bash
# 1. Dry run (validates config, routing chain, and payload shape; calls no external CLI)
cat <<'EOF' | node src/dispatch.cjs --dry-run --allow-claude --credits-off-confirmed
{"task_id":"review-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"Review this snippet","require_write":false}
EOF

# 2. Pre-check (--check verifies auth, CLI version, and flags; sends no inference content)
cat <<'EOF' | node src/dispatch.cjs --check --allow-claude --allow-agy
{"task_id":"check-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"check","require_write":false}
EOF

# 3. Live dispatch (target nodes and credits-off confirmation must be authorized explicitly)
cat <<'EOF' | node src/dispatch.cjs --allow-claude --credits-off-confirmed --allow-agy
{"task_id":"review-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"Review the given source snippet","require_write":false}
EOF
```

#### PowerShell (Windows)

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$request = @{
  task_id = 'review-001'
  intent = 'code_review'
  allowed_paths = @('src/dispatch.cjs')
  context_payload = 'Review the edge cases in the given source snippet.'
  require_write = $false
} | ConvertTo-Json -Compress

$request | node .\src\dispatch.cjs --dry-run --allow-claude --credits-off-confirmed
$request | node .\src\dispatch.cjs --allow-claude --credits-off-confirmed --allow-agy
```

### 4. Standard JSON receipts

**External node completed (`completed`):**

```json
{
  "status": "completed",
  "node_used": "claude",
  "fallback_triggered": false,
  "exit_reason": "completed",
  "output": "...",
  "artifacts": []
}
```

**Write-task siding handoff (`handoff_required` -> `--finish`):**

```json
{
  "status": "handoff_required",
  "node_used": "codex",
  "fallback_triggered": false,
  "exit_reason": "controller_handoff",
  "output": { "lease_token": "550e8400-e29b-41d4-a716-446655440000" },
  "artifacts": [
    {
      "worktree": "/path/to/.signalbox/worktrees/dispatch-.../repo",
      "base": "abc1234...",
      "stat": "",
      "changed": [],
      "untracked": [],
      "outside_scope": []
    }
  ]
}
```

Once the local controller finishes editing and verifying inside the detached worktree, release the lease and run the scope audit:

```bash
node src/dispatch.cjs --finish 550e8400-e29b-41d4-a716-446655440000
```

`--finish` returns `released` when every changed and untracked path stays within `allowed_paths`, or `review_required` (`exit_reason: "outside_scope"`) if any edit crosses the boundary.

### 5. Run the offline tests

```bash
node --test
```

Tests execute inside disposable temporary directories against mock drivers. They do **not** invoke any real external subscription CLI and consume zero account quota.

### 6. Install the `sigbox` command (optional)

From a local clone of this repository:

```bash
npm install -g .
sigbox --dry-run --allow-agy < request.json
```

Use `npm link` if you want edits in your clone to take effect immediately. `sigbox` invokes `src/dispatch.cjs` with identical flags. The manifest uses the package name `signalbox-cli` because `signalbox` is already taken on npm; it is not published.

A global install keeps example configs inside the package directory, so point `SIGNALBOX_ROUTING_CONFIG` and `SIGNALBOX_LOCAL_CONFIG` at your own copies rather than modifying installed package files.

---

### Relay pipeline (`--chain`)

`sigbox --chain claude,agy ...` (or `"pipeline": ["claude", "agy"]` in the task JSON) runs the nodes
back to back without returning to the upstream controller. Each worker must answer with one
micro-tagged line (`T1 s:OK f:<files> v:<verification> e:<error|-> a:<assumptions|->`); on `s:OK` the
line is saved as `~/.signalbox/artifacts/<task_id>_step<n>.md` and that path becomes the next node's
`context_payload`. Any `s:BLK`, `s:OS`, `s:RTY` or invalid reply aborts the chain and releases all
leases. Details are in [PROTOCOL.md](PROTOCOL.md).

### `driver:model` aliases, wire gate and ledger

- `--node claude:haiku` (one node, no fallback) and `--chain claude:haiku,agy:carbon` resolve aliases from
  [`aliases.json`](aliases.json) (`claude:haiku|sonnet|opus`, `agy:hydrogen|neon|carbon`,
  `codex:luna|sol|astra`) and forward the exact `--model` and `--effort` to the CLI. `codex` aliases are
  valid for `--node` only (a handoff reports the resolved model and effort); chains stay `claude`/`agy`.
- Every external dispatch is wire-validated by default; `--raw-output` opts a single dispatch out.
  `--lane literature|storyboard` additionally allows a short director's note before the wire line.
- Completed output is claim-checked to `<artifact_dir>/<task_id>.md` (`artifact_ptr` in the receipt) and each
  executed dispatch appends a row to `~/.signalbox/state.jsonl` (`SIGNALBOX_STATE_LEDGER` overrides).
- Prompts are assembled static-first (rules, target files, then the dynamic tail) so the prefix caches.

## Compatibility Baseline and Disclaimers

Review these technical boundaries before putting `signalbox` in front of local subscriptions:

1. **Verified runtime and CLI baseline**:
   - **Node.js**: `>= 20.0.0`
   - **Claude Code CLI**: `2.1.336` (`2.1.x` patch series supported)
   - **AGY CLI**: `1.5.27` (`1.5.x` patch series supported)
   - If an upstream CLI update alters flags, `--output-format json` / `stream-json` schemas, or `/usage` responses, the driver's strict version and capability checks fail closed and halt the run until the matching driver under `src/drivers/` is updated.
2. **Accounts and platform risk control**:
   - `signalbox` provides local OS process scheduling, argument validation, and Git worktree isolation only. It contains **no** code that bypasses authentication, cracks quotas, forges identity, or evades rate limits.
   - You are responsible for ensuring your subscription accounts are obtained lawfully and used in compliance with each provider's terms of service. Any loss resulting from rate limiting, account restrictions, risk-control enforcement, or quota policy changes is borne solely by you.
3. **No guarantee of output quality**:
   - `signalbox` handles task routing, context isolation, and receipt packaging only. Reasoning accuracy, code quality, and review depth depend entirely on the underlying subscription models you select, how you decompose tasks, and your collaboration rules. No uniform guarantee is made for the output of any cross-model combination.
   - Treat every patch or conclusion from an external node as unverified input. The local controller must complete second-evidence acceptance against the actual source tree and tests.

---

## License

[MIT](LICENSE)
