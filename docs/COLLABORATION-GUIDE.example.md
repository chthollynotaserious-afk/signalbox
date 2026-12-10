# Local Multi-Agent Collaboration Guide (Generic Template)

**English** | [简体中文](COLLABORATION-GUIDE.example.zh-CN.md)

This guide sets out the boundaries of collaboration between a local controller (for example Codex) and external first-party subscription CLIs (Claude, AGY): the hard lock against extra billing, concurrency limits, and the Git worktree acceptance flow. Copy it to `docs/COLLABORATION-GUIDE.md` and adapt it to your environment. For declarative `generic-cli` custom nodes, `--json-stdin`, and `orchestrator_rate_limit`, see the [Custom Nodes Guide](CUSTOM-NODES.md).

---

## 1. Concurrency limits and dispatch principles

- **Three mutually exclusive concurrency tiers (`limits` + `subagent_policy`)**:
  1. **Standard direct mode (`2 + 1 + 1`, or `2 + 2 + 2` in customized deployments)**: top-level OS processes are governed directly by the dispatcher's cross-process slot locks (`codex`, `claude`, `agy`), with `subagent_policy: { "mode": "capped", "max_per_session": 0, "allow_unbounded": false }` forbidding external CLIs from spawning internal subagents.
  2. **Controlled subagent mode (`2 + 1(+1) + 1(+1)`, default)**: each external node keeps 1 top-level main-session slot and is permitted to spawn at most 1 native internal subagent (`subagent_policy: { "mode": "capped", "max_per_session": 1, "allow_unbounded": false }`).
  3. **Custom unbounded / burn mode (`unbounded`)**: explicitly lifts the internal subagent cap hint (`"mode": "unbounded"`, `"allow_unbounded": true`) for concentrated use of high-headroom subscriptions, recording `"subagent_guard": "bypassed"` in trace logs. Setting `"mode": "unbounded"` without `"allow_unbounded": true` fails closed (`unsafe_subagent_policy`). Regardless of tier, top-level slot locks (`The Tablet`), fail-closed billing locks (`Deadman's Handle`), and timeout process-tree cleanup (`Red Aspect`) remain strictly enforced.
- **Minimum-context dispatch**: each dispatch sends an external node only the smallest redacted excerpt needed for the task. Never send credentials, personal data or unrelated business data.
- **External read-only, writes stay local**: external CLI nodes are used only for read-only review, analysis, or generating candidate patches. Any write task (`require_write: true`) is executed by the local controller in a separate detached Git worktree.
- **Close out failures**: when the same trial path makes no progress for two consecutive rounds, stop it. Keep the checkpoint, a minimal reproduction and the blocking reason, rather than retrying without end and burning quota.

---

## 2. Quota and extra-billing rules

1. **No implicit metered billing**: never enable a pay-per-use API key, a third-party gateway, Claude Extra Usage or auto-recharge, or a Google credits fallback on your own initiative.
2. **Claude dispatch confirmation**: the caller must first confirm on the account side that both usage credits and auto-recharge are off, then pass that confirmation explicitly for this run with `--credits-off-confirmed`. Otherwise the driver refuses to run, before spawning any child process.
3. **AGY credits hard lock**: on every call, `agy-cli.cjs` generates a temporary session config that forces `useG1Credits: false`, `toolPermission: "strict"` and `allowNonWorkspaceAccess: false`, and reads `/usage` first to confirm the remaining subscription quota.
4. **Manual release window for restricted environments**: if a restricted sandbox reads AGY `/usage` and gets only an isolated `Access is denied`, the operator may, after verifying the subscription balance by hand, temporarily set `nodes.agy.manual_quota_override_until` in `config/routing.json` to an ISO timestamp with a time zone. At all other times keep it `null`.

---

## 3. Budget modes (`budget_mode`)

- **`normal` (default)**: nodes are tried in the order of the chain defined for each `intent` in `config/routing.json`, with the local controller (`codex`) as the final fallback.
- **`conserve_codex`**: switch to this when the controller's remaining quota is tight. `deep_analysis` and `code_implement` then reserve the controller's budget (skipping the automatic fallback) and add `agy` as a read-only alternative. If `require_write: true`, the dispatcher returns `split_required` directly, asking you to split the work into read-only candidate patches first and verify them locally.

---

## 4. Single dispatch entry point and second-evidence acceptance

1. **Pre-check and rehearsal**:
   - `--dry-run`: validates the config, input format and authorization chain. It takes no live concurrency slot and calls no external CLI.
   - `--check`: runs a read-only version, authentication and flag pre-check against the authorized external nodes. It submits no inference content.
2. **Worktree isolation and out-of-scope check**:
   - With `require_write: true`, `dispatch.cjs` creates a separate detached worktree from the current Git repository's `HEAD`. The path is set by `SIGNALBOX_WORKTREE_ROOT` or by `worktree_root` in `config/local.json`.
   - After the controller finishes editing, it must run `node src/dispatch.cjs --finish <lease_token>` to release the lease and check `outside_scope`. If anything was modified outside the allowed scope, the receipt returns `review_required` and a non-zero exit code.
3. **Second-evidence acceptance**:
   - Any text returned by an external model is untrusted external input. The controller must check it against the local source, the Git diff and real test results before deciding whether to integrate it.

---

## 5. Failure recovery and optional browser acceptance

- **Timeout cleanup**: when a node times out, Windows clears the whole process tree with `taskkill /PID <pid> /T /F`, and Unix terminates the full process group with `SIGKILL` (`-pid`). The lease slot is released only once the process is confirmed to have exited completely; otherwise it stays in quarantine until someone inspects `leases/` by hand.
- **Manual lock clearing**: never clear the lock directory in bulk by age. First check the `pid`, `task_id` and `started` fields in `leases/*.json`, confirm no live process remains, and only then remove the leftover files or the empty `.state-lock` directory by hand.
- **Optional browser acceptance placeholder**: for end-to-end UI acceptance with a local browser, configure a dedicated `browser.profile_dir`, `browser.debug_port` and `browser.target_url` in `config/local.json`, fully isolated from your everyday browser profile.
