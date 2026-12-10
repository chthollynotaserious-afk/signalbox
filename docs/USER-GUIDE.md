# signalbox User Guide

**English** | [简体中文](USER-GUIDE.zh-CN.md)

signalbox has no graphical interface. You talk to it with one JSON request on `stdin`, and it answers with one JSON receipt on `stdout`. This guide explains how to use it from the terminal, how to read what it says back, and what to do when it refuses.

For the design rules behind it, see the [collaboration guide](COLLABORATION-GUIDE.example.md).

---

## 1. The mental model

Three parties are involved:

| Party | Role |
| --- | --- |
| **You or your controller** | Sends the request. Usually a script or a local controller such as Codex, but you can also pipe JSON in by hand. |
| **signalbox** | Checks the request, picks a node from the routing chain, takes a slot, runs the node, and returns a receipt. It never edits your code itself. |
| **Nodes** | `claude` and `agy` (external, read-only) and `codex` (your local controller, the only one allowed to write). |

Two rules explain most of what you will see:

- **External nodes are read-only.** A request with `require_write: true` is never sent to `claude` or `agy`. It is handed back to the local controller in an isolated worktree. To get code out of an external node anyway, ask for a reviewable patch with `deliver_patch` (section 6b).
- **The default answer is no.** If signalbox cannot confirm that a run is authorized and free of extra billing, it skips that node and says why.

---

## 2. First run in five minutes

1. **Copy the config templates** (once):

   ```bash
   cp config/routing.example.json config/routing.json
   cp config/local.example.json config/local.json
   ```

2. **Rehearse.** This validates the config and the request and calls nothing external:

   ```bash
   echo '{"task_id":"hello-001","intent":"quick_check","allowed_paths":[],"context_payload":"ping","require_write":false}' | node src/dispatch.cjs --dry-run --allow-agy
   ```

   A healthy answer has `"status":"dry_run"` and `"exit_reason":"simulated"`.

3. **Pre-check.** This confirms the CLI is installed and logged in, and sends no task content:

   ```bash
   echo '{"task_id":"hello-002","intent":"quick_check","allowed_paths":[],"context_payload":"ping","require_write":false}' | node src/dispatch.cjs --check --allow-agy
   ```

4. **Dispatch for real**, once you have confirmed on the account side that credits and auto-recharge are off:

   ```bash
   echo '{"task_id":"review-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"Review the timeout handling in this snippet: ...","require_write":false}' | node src/dispatch.cjs --allow-claude --credits-off-confirmed --allow-agy
   ```

On PowerShell, build the request as a string and pipe it, as shown in the README. Always keep the request UTF-8.

---

## 3. Writing a request

| Field | Type | Meaning |
| --- | --- | --- |
| `task_id` | string | Your label for this task. Must pass the format check, otherwise `invalid_task_id`. |
| `intent` | string | Which routing chain to use. Must exist in `config/routing.json`, otherwise `invalid_intent`. |
| `context_payload` | string | The text sent to the node. Must be non-empty and at most 512 KiB. Send the smallest redacted excerpt that does the job. |
| `require_write` | boolean | `true` if the task must change files. External nodes are then skipped. |
| `allowed_paths` | string array | Repo-relative paths the task may touch, with `/` separators, at most 128 entries. Must be non-empty when `require_write` is `true`. Paths such as `.git` are rejected. |

| `deliver_patch` | boolean, optional | `true` asks the external node to answer with a patch you can review (see [section 6b](#6b-patch-delivery-from-external-nodes)). Needs a non-empty `allowed_paths` and `require_write: false`, otherwise `invalid_patch_request`. |

The whole request must stay under 1 MiB.

### Intents and their default chains

| Intent | Chain (tried in order) | Default timeout |
| --- | --- | --- |
| `code_review` | `claude`, `agy`, `codex` | 240 s |
| `quick_check` | `agy`, `codex` | 240 s |
| `deep_analysis` | `claude`, `codex` | 360 s |
| `code_implement` | `claude`, `agy`, `codex` | 360 s |

You can edit the chains, timeouts and `cooldown_ms` in `config/routing.json`.

---

## 4. Flags

| Flag | Effect |
| --- | --- |
| `--dry-run` | Validate only. No slot taken, no external CLI called. |
| `--check` | Read-only pre-check of version, login and flags on authorized nodes. No task content sent. |
| `--allow-claude` | Permit the `claude` node for this run. |
| `--allow-agy` | Permit the `agy` node for this run. |
| `--credits-off-confirmed` | Your statement that Claude usage credits and auto-recharge are off. Without it, `claude` is skipped on a real dispatch. |
| `--timeout-ms <n>` | Lower the timeout for this run. It can only shorten the configured limit. |
| `--finish <lease_token>` | Release a write task's lease and audit its scope. See section 6. |

Nodes are opt-in per run: a node you did not allow is skipped with `recipient_not_authorized`.

---

## 5. Reading the receipt

Every run prints one JSON line:

```json
{"status":"completed","node_used":"claude","fallback_triggered":false,"exit_reason":"completed","output":"...","artifacts":[]}
```

`fallback_triggered` is `true` when a node other than the first in the chain answered.

| `status` | Meaning | Exit code |
| --- | --- | --- |
| `completed` | An external node answered. The text is in `output`. | 0 |
| `checked` | The pre-check passed. | 0 |
| `dry_run` | The rehearsal passed. | 0 |
| `handoff_required` | The local controller must do this task. `output.lease_token` identifies the lease. | 0 |
| `released` | A write task was finished cleanly. | 0 |
| `review_required` | A write task changed files outside `allowed_paths`. Inspect before accepting. | 1 |
| `split_required` | `conserve_codex` mode refused a write task. Split it into a read-only patch request first. | 1 |
| `unavailable` | Every node in the chain was skipped or failed (`chain_exhausted`). | 1 |
| `failed` | The request or config was invalid, or the handoff failed. See `exit_reason`. | 1 |

Treat `output` from an external node as untrusted. Check it against your source, the Git diff and real tests before you use it.

### When a node is skipped

Skips are recorded per node in the trace. The usual reasons:

| Reason | What to do |
| --- | --- |
| `recipient_not_authorized` | Add `--allow-claude` or `--allow-agy`. |
| `billing_unconfirmed` | Confirm credits are off on the account, then add `--credits-off-confirmed`. |
| `local_write_only` | Expected for write tasks. External nodes never write. |
| `codex_budget_reserved` | `conserve_codex` mode is saving the controller's budget. |
| Driver errors such as a failed login or a rate limit | The node enters cooldown (`cooldown_ms`, 5 minutes by default) and the request falls back along the chain. |

---

## 6. Write tasks, step by step

1. Send a request with `"require_write": true` and a non-empty `allowed_paths`.
2. signalbox creates an isolated detached worktree from your repository's `HEAD` and returns `handoff_required` with a `lease_token` and the worktree path.
3. Your controller edits **inside that worktree**, not in your main checkout, and tests the result.
4. Release the lease and audit the scope:

   ```bash
   node src/dispatch.cjs --finish <lease_token>
   ```

   - `released`: every change was inside `allowed_paths`.
   - `review_required`: something outside scope changed. `artifacts[0].outside_scope` lists it. Do not merge until you have looked.
5. Bring the accepted changes into your main branch yourself, with your usual Git workflow.

Keep the token safe: `unknown_lease` means no active lease matches it.

---

## 6b. Patch delivery from external nodes

External nodes stay read-only, but they can still hand you code. Send a normal read-only request with `"deliver_patch": true` and the files it may change in `allowed_paths`:

```bash
echo '{"task_id":"fix-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"Fix the off-by-one in ...","require_write":false,"deliver_patch":true}' | node src/dispatch.cjs --allow-claude --credits-off-confirmed
```

signalbox tells the node to reply with one unified diff, then **applies it inside a throwaway detached worktree** and audits what really changed against `allowed_paths`. Nothing is ever applied to your main checkout. The receipt carries the verdict in `artifacts[0]`:

| Field | Meaning |
| --- | --- |
| `type` | Always `"patch"`. |
| `valid` | `true` only if the patch applied cleanly, changed at least one file, and stayed inside `allowed_paths`. |
| `patch` / `sha256` | The extracted diff text and its hash. |
| `files` / `stat` / `outside_scope` | What the patch changed, a `git diff --stat`, and any path outside `allowed_paths`. |
| `base` | The `HEAD` commit the patch was checked against. |

When `valid` is `true` the status is `completed`. Otherwise the status is `patch_rejected` (exit code 1) and `exit_reason` says why: `no_patch_found`, `apply_failed`, `outside_scope`, `empty_patch`, `patch_too_large`, `too_many_files`, or an unsupported shape (`unsupported_rename_or_copy`, `unsupported_binary`, `unsupported_file_mode`, `unsupported_path_quoting`). The node's raw answer is still in `output`.

Verifying is your controller's job, not signalbox's: re-run your tests on the candidate patch, then apply it yourself (for example `git apply`). A valid artifact means "applies cleanly and stays in scope", not "correct". Fallback does not re-ask another node after a rejected patch; your controller decides what to do next. Patches that rename, copy, or change binary files, symlinks, or submodules are refused outright, and CRLF-mangled diffs usually fail with `apply_failed`.

---

## 7. Where things live

Under `~/.signalbox/` by default, or wherever `SIGNALBOX_STATE_DIR` and `SIGNALBOX_WORKTREE_ROOT` point:

| Path | Contents |
| --- | --- |
| `state/leases/` | One file per active slot, with `pid`, `task_id` and `started`. |
| `state/node-health.json` | Which nodes are cooling down, and why. |
| `state/traces/YYYY-MM-DD.jsonl` | One line per run: intent, per-node decisions, status, duration. This is the first place to look when a run did something unexpected. |
| `worktrees/` | Isolated worktrees for write tasks. |

If a lease is left behind after a crash, check the `pid` in `leases/*.json`, confirm that process is gone, and only then delete the file by hand. Never clear locks in bulk by age.

---

## 8. Common problems

| Symptom | Likely cause and fix |
| --- | --- |
| `failed` with `invalid_json` | The request is not valid UTF-8 JSON. On PowerShell, set `$OutputEncoding` as in the README. |
| `failed` with `invalid_intent` | The intent is not defined in `config/routing.json`. |
| `failed` with `empty_write_scope` | A write task needs at least one entry in `allowed_paths`. |
| `unavailable` immediately | Every node was skipped. Read the per-node reasons in today's trace file. |
| A node that worked now fails the version check | The official CLI was upgraded past the verified range. See the compatibility section of the README. |
| `review_required` | Not an error in the tool. It is the scope audit doing its job. |

---

## 9. Safety checklist

- Confirm on the account side that credits and auto-recharge are off before you pass `--credits-off-confirmed`.
- Send minimum, redacted context. Never put credentials or personal data in `context_payload`.
- Write tasks happen only in the isolated worktree.
- Verify every external answer yourself before you act on it.
- signalbox never bypasses authentication or quotas, and it cannot protect you from violating a provider's terms. That part is yours.
