# Custom CLI Nodes and Controller Integration

**English** | [简体中文](CUSTOM-NODES.zh-CN.md)

`signalbox` ships with verified first-party drivers for Claude Code (`src/drivers/claude-cli.cjs`) and AGY (`src/drivers/agy-cli.cjs`). For other local subscription CLIs—such as bundled IDE command-line tools—`signalbox` provides a declarative, fail-closed adapter (`src/drivers/generic-cli.cjs`) configured in `config/nodes.custom.json`.

No unverified third-party command flags are hardcoded in this repository. Templates in `config/nodes.custom.example.json` (`workbuddy`, `zcode`) carry explicit `_UNVERIFIED_` placeholders that block execution before `spawn` until you verify them locally.

> **Billing unverified.** Unlike the first-party drivers, `generic-cli` cannot prove that a custom CLI bills only against your subscription. It checks no login state, plan, or gateway configuration, and `--credits-off-confirmed` is your own declaration passed through by `signalbox`, not an independent payment-status check. The child still inherits your user profile (`HOME`/`USERPROFILE`), so locally stored credentials remain reachable. Treat every custom node as unverified until you have confirmed its billing behavior yourself; vendor-specific drivers are the way to get real verification.
>
> **Worktree isolation is not a sandbox.** The detached worktree only fixes the child's working directory. A CLI with file tools can still reach the main repository or any other path you can write to via absolute paths. Custom nodes are therefore read-only by routing (`require_write: true` is never sent to them), and `allowed_paths` is not enforced for their output. As a detective (not preventive) control, `signalbox` fingerprints the main checkout before and after each custom-node run; if any tracked or untracked file changed there, the run fails with `main_repo_modified`, the node enters cooldown, and the chain does **not** fall back to another node. Edits you make yourself in the main checkout while a node is running will trip this too.

---

## 1. Three-step onboarding self-check

Complete all three checks before routing live tasks to a custom node:

### Step 1: Verify single-shot headless invocation and exit codes
Run the target CLI manually in a throwaway directory to confirm:
1. The exact local executable name or path (replacing `_UNVERIFIED_*_BIN_`).
2. The single-turn non-interactive flag (replacing `_UNVERIFIED_HEADLESS_FLAG_`).
3. Whether the tool accepts prompts via a command argument (`prompt_mode: "arg"` with `{{prompt}}` in `args_template`) or UTF-8 standard input closed immediately on EOF (`prompt_mode: "stdin"` without `{{prompt}}`).
4. Deterministic exit codes: `0` on success and non-zero on failure.

`src/drivers/generic-cli.cjs` runs with `shell: false` (no shell interpolation) and refuses to spawn whenever `command` or any entry in `args_template` contains `_UNVERIFIED_`.

Two practical limits follow from `shell: false`:
- **Windows `.cmd`/`.bat` shims cannot be spawned.** Point `command` at the underlying `.exe`, or use `node` with the script path as the first `args_template` entry. Such configs fail with `invalid_node_config`.
- **`prompt_mode: "arg"` has a size budget** (about 20 KB on Windows, 100 KB elsewhere). A larger prompt skips the node with `prompt_too_large` and no cooldown; use `prompt_mode: "stdin"` for big prompts.

### Step 2: Configure billing isolation (`billing_guard` and `strip_env_keys`)
Copy the template to your gitignored local file (or point `SIGNALBOX_CUSTOM_NODES_CONFIG` at your copy):

```bash
cp config/nodes.custom.example.json config/nodes.custom.json
```

In each custom node definition:
- Keep `"require_confirmed_flag": true` under `billing_guard`. Setting it to `false` or omitting it fails closed before `spawn`. On every live run, the caller must pass `--credits-off-confirmed` along with `--allow-node <name>` (or `--allow-custom`).
- The child process environment is an allowlist: only OS basics (`PATH`, `HOME`, `TEMP`, locale variables, and similar) are passed through. Any other variable your CLI genuinely needs (for example its own config directory) must be listed in `pass_env_keys`.
- List every pay-per-use API key variable in `billing_guard.strip_env_keys` (for example `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`) as a second line of defense. `generic-cli.cjs` removes those keys case-insensitively from the child process environment before spawning, and `strip_env_keys` always wins over `pass_env_keys`, so the CLI cannot silently fall back to metered API billing.
- Execution working directory is locked to a fresh Git detached worktree created under `~/.signalbox/worktrees` and removed once the dispatch completes. `generic-cli.cjs` verifies that `--workdir/.git` is a regular file (a Git worktree pointer) and refuses to execute directly in the main repository root.

### Step 3: Verify with offline mocks and pre-checks
1. Run the offline suite to verify driver contracts without invoking external tools:
   ```bash
   node --test tests/dispatch.test.cjs
   ```
2. Add the verified node name to an intent chain in `config/routing.json` (keeping `codex` as the final fallback) and rehearse before sending live prompts:
   ```bash
   cat <<'EOF' | node src/dispatch.cjs --json-stdin --dry-run --allow-node workbuddy --credits-off-confirmed
   {"task_id":"dry-custom-001","intent":"quick_check","allowed_paths":["src/dispatch.cjs"],"context_payload":"check","require_write":false}
   EOF

   cat <<'EOF' | node src/dispatch.cjs --json-stdin --check --allow-node workbuddy
   {"task_id":"chk-custom-001","intent":"quick_check","allowed_paths":["src/dispatch.cjs"],"context_payload":"check","require_write":false}
   EOF
   ```

---

## 2. Controller pipe contract (`--json-stdin`)

External controllers and automation loops can drive `signalbox` through a single-line JSON pipe via `--json-stdin`:

- **Input (`stdin`)**: one UTF-8 JSON task object (`task_id`, `intent`, `allowed_paths`, `context_payload`, `require_write`), up to 1 MiB.
- **Output (`stdout`)**: exactly one line of UTF-8 JSON carrying `{ status, node_used, fallback_triggered, exit_reason, output, artifacts }`.
- `--json-stdin` is mutually exclusive with `--finish <lease_token>` (combining both fails closed with `invalid_flags`).

#### Bash / macOS / Linux

```bash
cat <<'EOF' | node src/dispatch.cjs --json-stdin --allow-node workbuddy --credits-off-confirmed
{"task_id":"custom-001","intent":"quick_check","allowed_paths":["src/dispatch.cjs"],"context_payload":"Inspect timeout handling in this snippet.","require_write":false}
EOF
```

#### PowerShell (Windows)

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$request = @{
  task_id = 'custom-001'
  intent = 'quick_check'
  allowed_paths = @('src/dispatch.cjs')
  context_payload = 'Inspect timeout handling in this snippet.'
  require_write = $false
} | ConvertTo-Json -Compress

$request | node .\src\dispatch.cjs --json-stdin --allow-node workbuddy --credits-off-confirmed
```

---

## 3. Orchestrator rate limit (`orchestrator_rate_limit`)

When an automated controller invokes `signalbox` inside a retry loop, a bug in the controller can burn through subscription quota quickly. Enable `orchestrator_rate_limit` in `config/routing.json` to cap live dispatches per sliding 60-minute window:

```json
"orchestrator_rate_limit": {
  "enabled": true,
  "max_dispatches_per_hour": 30
}
```

- Dispatch timestamps are stored atomically in `~/.signalbox/state/orchestrator-rate.json` under `.state-lock`.
- Once the rolling 1-hour count reaches `max_dispatches_per_hour`, `signalbox` halts before spawning any external process, exits with code `1`, and returns:
  ```json
  {"status":"quota_guard_tripped","node_used":null,"fallback_triggered":false,"exit_reason":"orchestrator_rate_limit_exceeded","output":null,"artifacts":[]}
  ```
- `--dry-run` and `--check` probes do not consume hourly dispatch budget.

---

## 4. Handling mixed-model (auto-routing) IDEs

Some desktop IDE CLIs route requests across multiple underlying models automatically and surround code output with conversational prose or intermediate drafts.

1. **Pin the model explicitly whenever supported.** If the CLI exposes a verified model or reasoning-effort flag, hard-code it inside `args_template` after Step 1 verification so quota burn and output format remain predictable.
2. **Use `extract_last_fence: true` plus local test gates when model pinning is unavailable.** Enabling `"extract_last_fence": true` instructs `generic-cli.cjs` to discard surrounding chatter and earlier draft blocks, returning only the content inside the last Markdown fenced code block (falling back to trimmed raw output when no fence appears). Treat the extracted result strictly as an unverified candidate patch, and rely on local unit tests, `git diff`, and `--finish` scope auditing as the acceptance gate.

---

## 5. Custom node schema reference

| Field | Required | Description |
| --- | --- | --- |
| `driver` | No | Must be `"generic-cli"` (default). |
| `command` | Yes | Executable name or path. Must not contain `_UNVERIFIED_`. |
| `args_template` | Yes | String array of arguments. Must not contain `_UNVERIFIED_`. |
| `prompt_mode` | Yes | `"arg"` (replaces `{{prompt}}` in `args_template`) or `"stdin"` (pipes prompt to `stdin` and closes EOF). |
| `slots` | No | Top-level cross-process lease cap (`1` or `2`, default `1`). |
| `billing_guard.require_confirmed_flag` | Yes | Must be `true` (fail-closed). |
| `billing_guard.strip_env_keys` | No | Environment variable names stripped case-insensitively from child `env`. |
| `pass_env_keys` | No | Extra environment variable names passed to the child on top of the OS-basics allowlist (default none). `strip_env_keys` takes precedence. |
| `extract_last_fence` | No | Boolean (default `false`). Extracts the last Markdown fenced code block from `stdout`. |

---

## 6. Tunable routing settings (`config/routing.json`)

Defaults match the original behavior; every value is validated against safe bounds and fails closed when out of range.

| Key | Default | Allowed |
| --- | --- | --- |
| `limits.codex` / `limits.claude` / `limits.agy` | `2` / `1` / `1` | `1–4` / `1–2` / `1–2` |
| `nodes.claude.model`, `nodes.claude.effort` | `sonnet`, `medium` | a supported Claude model; `low`/`medium`/`high`/`default` |
| `nodes.claude.allowed_subscription_types` | `["pro"]` | 1–8 plan names, e.g. `["pro","max"]` |
| `nodes.claude.verified_version` | `2.1.336` | `X.Y.Z`; same `X.Y` series, patch ≥ given |
| `nodes.agy.model`, `nodes.agy.effort` | `gemini-4-hydrogen-low`, `low` | an AGY catalog slug; `low`/`medium`/`high`/`default` |
| `nodes.agy.verified_version` | `1.5.27` | `X.Y.Z`; same `X.Y` series, patch ≥ given |
| `nodes.agy.useG1Credits` | `false` | must stay `false` (billing safety) |
| `nodes.claude.unknown_quota` | `allow` | `allow` or `block`. When the Claude usage panel cannot be read, `allow` proceeds (only an explicit 0% stops the run); `block` refuses with `QUOTA_UNKNOWN`. Without a configured usage helper the quota is always unknown, so `block` stops Claude entirely. |
| `orchestrator_rate_limit.enabled` | `true` in the example | `true`/`false`; the example config now enables it (30 dispatches per hour). |
| `handoff_lease_ttl_ms` | `14400000` (4 h) | `60000`–`604800000` |

`subagent_policy` is a best-effort prompt hint: `signalbox` prepends the cap to the task text but cannot observe or enforce how many subagents a CLI actually starts. The trace therefore records `subagent_guard: "hint:N"` (or `"bypassed"`), not a verified count.

The environment variable `SIGNALBOX_LOCK_TIMEOUT_MS` (default `5000`) sets how long a process waits for `.state-lock` before returning `state_lock_busy`.

Stale state is recovered automatically: a `.state-lock` or driver lease whose owning process is gone is reclaimed, and an abandoned controller handoff lease (no `--finish`) expires after `handoff_lease_ttl_ms`. Quarantined leases (a driver tree that could not be proven dead) are never reclaimed automatically. An expired handoff's worktree is left on disk because it may hold unreviewed work.
