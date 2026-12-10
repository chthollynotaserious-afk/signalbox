# signalbox

**English** | [简体中文](README.zh-CN.md)

> Local-first CLI router and scheduler that reuses your logged-in subscriptions with fail-closed billing guardrails.

A zero-dependency local multi-agent CLI dispatcher.

A signal box does not drive trains. It decides which route may be opened and which stretch of track is occupied right now, and it holds the signal at red whenever the facts are unclear. signalbox does the same for local CLIs: it schedules tasks onto first-party subscription CLIs you are already logged in to (Claude Code, Antigravity / AGY CLI, and controllers such as Codex), interlocks slots across processes, and keeps every path that could incur extra charges closed.

Concretely, it provides a **hard lock against extra billing**, **cross-process concurrency slots (`2+1+1`)**, **node circuit-breaking with cooldown**, **Git worktree write isolation**, and a **second-evidence acceptance loop on the controller side**.

---

## Core concepts

The names below are metaphors for existing mechanisms. They introduce no new behavior.

| Metaphor | Mechanism | Where |
| --- | --- | --- |
| **The Tablet** | Cross-process slot lock: an atomic directory lock (`.state-lock`) and lease files (`leases/`). Only the holder of a lease may enter the section. | `src/dispatch.cjs` |
| **The Siding** | Write tasks (`require_write: true`) run in a separate Git detached worktree, leaving the main line untouched. On `--finish`, changes are checked against `allowed_paths`; anything outside is flagged `review_required`. | `src/dispatch.cjs` |
| **Deadman's Handle** | The fail-closed billing lock: if the run cannot be confirmed as a first-party subscription, or credits-off has not been explicitly confirmed, the child process is never started. | `src/drivers/claude-cli.cjs`, `src/drivers/agy-cli.cjs` |
| **Red Aspect** | Circuit-breaking cooldown: after a node error or rate limit, state is written to `node-health.json`; during the cooldown the node shows red and requests fall back along the chain. | `src/dispatch.cjs` |

---

## Features

- **Zero third-party dependencies**: built only on Node.js built-in modules (`node:fs`, `node:child_process`, `node:util`, `node:crypto`). No `npm install` needed.
- **Fail-closed billing guard**:
  - **Claude driver (`src/drivers/claude-cli.cjs`)**: requires a first-party `claude.ai` Pro login, detects and rejects third-party proxy, API key, or gateway configuration, and blocks before the child process starts unless `--credits-off-confirmed` is passed explicitly.
  - **AGY driver (`src/drivers/agy-cli.cjs`)**: generates a strict temporary session config on every run, hard-coding `useG1Credits: false` and `toolPermission: "strict"`, so it cannot fall back to paid credits.
- **Cross-process concurrency control and circuit-breaking**: an atomic directory lock (`.state-lock`) and lease files (`leases/`) enforce the limits `codex: 2`, `claude: 1`, `agy: 1` across processes. On node errors or rate limits, `node-health.json` is written, the node enters cooldown, and requests fall back along the chain.
- **Git worktree write isolation and out-of-scope audit**: write tasks (`require_write: true`) always run in a separate detached worktree. On releasing the lease (`--finish <lease_token>`), changes are compared with `allowed_paths`, and any out-of-scope modification is flagged `review_required` immediately.
- **Process-tree cleanup on timeout**: `taskkill /T /F` on Windows and `SIGKILL` on Unix terminate the timed-out process tree, so no zombie keeps consuming subscription quota.

---

## Architecture

```text
+--------------------+      JSON (stdin)      +-----------------------------+
|  Local Controller  | ---------------------> |      src/dispatch.cjs       |
|  (e.g. Codex CLI)  | <--------------------- |  - validate config/request  |
+--------------------+     Receipt (stdout)   |  - cross-process lease      |
         |                                    |    lock (2+1+1)             |
         | require_write: true                |  - cooldown and fallback    |
         v                                    +--------------+--------------+
+--------------------+                                       |
|  Detached Worktree |                        +--------------+--------------+
|  (--finish audit)  |                        |                             |
+--------------------+                        v                             v
                                +--------------------------+  +--------------------------+
                                | drivers/claude-cli       |  | drivers/agy-cli          |
                                | - first-party Pro check  |  | - useG1Credits: false    |
                                | - credits-off hard lock  |  | - /usage quota pre-check |
                                | - redaction, read-only   |  | - strict permission      |
                                |   tool restrictions      |  |   isolation              |
                                +--------------------------+  +--------------------------+
```

### Directory layout

```text
signalbox/
├── config/
│   ├── local.example.json          # Template for local paths and browser placeholders
│   └── routing.example.json        # Template for generic routing chains, timeouts and budget modes
├── docs/
│   ├── COLLABORATION-GUIDE.example.md        # Template for multi-agent collaboration and acceptance rules (English)
│   ├── COLLABORATION-GUIDE.example.zh-CN.md  # Same template in Simplified Chinese
│   ├── USER-GUIDE.md                         # How to use signalbox from the terminal (English)
│   └── USER-GUIDE.zh-CN.md                   # Same guide in Simplified Chinese
├── src/
│   ├── dispatch.cjs                # Dispatch entry point (slots, circuit-breaking, worktree isolation)
│   └── drivers/
│       ├── agy-cli.cjs             # AGY CLI wrapper driver
│       └── claude-cli.cjs          # Claude Code CLI wrapper driver
├── tests/
│   └── dispatch.test.cjs           # Fully offline contract and isolation tests
├── .gitattributes
├── .gitignore
├── LICENSE                         # MIT License
├── package.json                    # Package manifest; registers the `sigbox` command
├── README.md                       # English
└── README.zh-CN.md                 # 简体中文
```

---

## Quick start

New to signalbox? Read the [User Guide](docs/USER-GUIDE.md) first: it explains the request, the receipt and what to do when a node is refused.

### 1. Requirements

- **Node.js**: `>= 20.0.0` (for `node --test` and `node:util` `parseArgs`)
- **Git**: used for detached worktree isolation of write tasks and for diff-scope auditing
- Subscription CLIs already logged in locally with a first-party account (enable as needed): `claude` / `agy`

### 2. Copy the config files

```bash
cp config/routing.example.json config/routing.json
cp config/local.example.json config/local.json
```

> `config/routing.json` and `config/local.json` are listed in `.gitignore`, so they will not be committed by accident.

Edit the executable paths or cache directories in `config/local.json` as needed, or override them with environment variables:

| Variable | Description | Default |
| --- | --- | --- |
| `SIGNALBOX_ROUTING_CONFIG` | Path to the routing config file | `<repo>/config/routing.json` |
| `SIGNALBOX_LOCAL_CONFIG` | Path to the local paths config file | `<repo>/config/local.json` |
| `SIGNALBOX_STATE_DIR` | Directory for leases, health state and trace logs | `~/.signalbox/state` |
| `SIGNALBOX_WORKTREE_ROOT` | Root directory for write-task detached worktrees | `~/.signalbox/worktrees` |
| `SIGNALBOX_CLAUDE_BIN` | Claude CLI executable or command name | `claude` (or the default local install path) |
| `SIGNALBOX_CLAUDE_CONFIG_DIR` | Claude config directory | `~/.claude` |
| `SIGNALBOX_CLAUDE_USAGE_HELPER` | Optional standalone script that parses the `/usage` panel | `null` |
| `SIGNALBOX_AGY_BIN` | AGY CLI executable or command name | `agy` (or the default local install path) |
| `SIGNALBOX_AGY_SETTINGS_DIR` | AGY settings directory | `~/.gemini` |

### 3. Standard request and invocation examples

The request body is passed to `src/dispatch.cjs` as UTF-8 `stdin`:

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
# 1. Dry run (validates config, routing chain and input shape; calls no external CLI)
cat <<'EOF' | node src/dispatch.cjs --dry-run --allow-claude --credits-off-confirmed
{"task_id":"review-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"Review this snippet","require_write":false}
EOF

# 2. Pre-check (--check verifies authentication and argument compatibility; sends no inference content)
cat <<'EOF' | node src/dispatch.cjs --check --allow-claude --allow-agy
{"task_id":"check-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"check","require_write":false}
EOF

# 3. Real dispatch (target nodes and credits-off confirmation must be authorized explicitly)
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

**Write-task handoff and release (`handoff_required` -> `--finish`):**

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

After the controller has made its edits in the worktree and accepted them, release the lease and audit the change scope with:

```bash
node src/dispatch.cjs --finish 550e8400-e29b-41d4-a716-446655440000
```

### 5. Run the offline tests

```bash
node --test tests/dispatch.test.cjs
```

All tests run in throwaway temporary directories against mock drivers. They do **not** call any real external subscription CLI and do **not** consume any account quota.

### 6. Install the `sigbox` command (optional)

From a clone of this repository:

```bash
npm install -g .
sigbox --dry-run --allow-agy < request.json
```

Use `npm link` instead if you want edits to the clone to take effect immediately. `sigbox` is the same program as `node src/dispatch.cjs` and takes the same flags. The package name is `signalbox-cli` because `signalbox` is already taken on npm; it has not been published.

A global install keeps the example configs inside the package directory, so point `SIGNALBOX_ROUTING_CONFIG` and `SIGNALBOX_LOCAL_CONFIG` at your own copies instead of editing files there.
---

## Disclaimer and compatibility

Please read the following terms and technical boundaries before using this project:

1. **Accounts and platform risk control**:
   - This project only provides local process scheduling, argument validation and worktree isolation. It contains **no** code that bypasses authentication, cracks quotas, forges identity or evades rate limits.
   - You are responsible for ensuring that the subscription accounts you use are obtained lawfully and that you comply with the relevant provider's terms of service. Any loss caused by rate limiting, bans, changes to risk-control policy or changes to quota rules is borne by you.
2. **CLI version compatibility**:
   - The drivers in this repository were written against these verified official CLI versions:
     - **Claude Code CLI**: `2.1.336` (the `2.1.x` patch series is supported)
     - **AGY CLI**: `1.5.27` (the `1.5.x` patch series is supported)
     - **Node.js**: `>= 20.0.0`
   - If an official CLI upgrade changes command-line arguments, the structure of `--output-format json` / `stream-json`, or the `/usage` response format, the drivers' strict version check will block the run and report an error. The matching driver under `src/drivers/` must then be updated before use.
3. **No guarantee of output quality**:
   - This project only handles task routing, context isolation and receipt packaging. Reasoning accuracy, code generation quality and review depth depend entirely on the underlying subscription models you choose, how finely you split tasks, and your own collaboration rules. The project makes no uniform guarantee about the output quality of any cross-model combination.
   - Any patch or conclusion returned by an external node is to be treated as input awaiting verification. The local controller must complete a second-evidence acceptance against the source and real tests.

---

## License

[MIT](LICENSE)
