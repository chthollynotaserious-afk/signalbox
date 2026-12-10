# signalbox wire protocol and relay pipeline

## Micro-tagged wire line

A worker in a relay pipeline must reply with exactly one line:

```
T<n> s:<OK|BLK|OS|RTY> f:<files> v:<verification> e:<error|-> a:<assumptions|->
```

Validated by `src/wire.cjs` against
`^T\d+\s+s:(OK|BLK|OS|RTY)\s+f:[^\s]+\s+v:[^\s]+\s+e:[^\s]+\s+a:[^\s]+$`
plus two extra checks: the reply must be a single line (no line breaks) and at most 2048 characters.

| status | meaning | chain behaviour |
| --- | --- | --- |
| `OK` | step succeeded | artifact written, next step starts |
| `BLK` | blocked | chain aborts |
| `OS` | out of scope / out of service | chain aborts |
| `RTY` | worker asks for a retry | chain aborts (no automatic retry) |

Prose, markdown fences, several lines or an unknown status are `INVALID_WIRE_FORMAT`.
signalbox then re-asks the same node once with a `RETRY_WIRE_ONLY` prompt. If the second reply is
still invalid the chain halts with `T<n> s:BLK f:- v:- e:WC@wire_gate a:-`.

## Relay pipeline

```
sigbox --chain claude,agy --allow-claude --allow-agy --credits-off-confirmed < task.json
```

or put `"pipeline": ["claude", "agy"]` in the task JSON (if both are given they must be identical).

- 2 to 8 hops; built-in external nodes `claude` and `agy` only. `codex` is a controller handoff and
  custom nodes are not supported in a chain.
- Read-only: `require_write` and `deliver_patch` are rejected. Every hop must be authorized before the first one runs.
- Step 1 receives the task `context_payload`. After each `s:OK`, signalbox writes the worker line to
  `<artifact_dir>/<task_id>_step<n>.md` (default `~/.signalbox/artifacts`, override with
  `SIGNALBOX_ARTIFACT_DIR` or `artifact_dir` in `config/local.json`) and passes that path as the
  `context_payload` of step n+1. No upstream controller is involved between hops.
- Each hop takes its normal lease (`2+1+1` caps) and releases it before the next hop. The lease is also
  released or quarantined on every abort path.
- Fail closed: the first non-`OK` step, invalid wire format, driver failure or busy lease aborts the chain.
  The receipt has `status: "chain_aborted"` and `failed_step: { step, node, status, wire }`; `output`
  carries that step's raw reply.
- Success returns `status: "completed"`, the last wire line as `output`, and one `relay` artifact per hop.

## Global wire gate

Wire validation is on for every external dispatch (single `route` dispatches and relays alike). Opt out of a
single dispatch with `--raw-output`; a relay cannot run raw (`invalid_flags`), and `--check`, `deliver_patch`
dispatches and codex handoffs are not gated. A single dispatch that is still invalid after the one
`RETRY_WIRE_ONLY` retry fails closed: `status: "failed"`, `exit_reason: "wire_gate"`,
`output: "T1 s:BLK f:- v:- e:WC@wire_gate a:-"`, and it never falls back to another node. A valid non-`OK` line
fails with `exit_reason: "step_<status>"`. On success `output` is the wire line.

The gate looks at the last non-empty line. For the strict lanes nothing may precede it.

### Hybrid lanes (`--lane literature|storyboard`, or `"lane"` in the task JSON)

A short director's note may precede the final wire line:

| note length (whitespace collapsed) | result |
| --- | --- |
| up to 80 characters | accepted |
| 81 to 120 characters | accepted, receipt gets `warnings: ["director_note_over_80"]` |
| over 120 characters | `INVALID_WIRE_FORMAT` (retry once, then fail closed) |

Markdown fences in the note are rejected. The note is handed to the next relay hop and, if present, stored in
`<task_id>.meta.json` (`{"lane":...,"note":...}`, at most 200 characters).

## `driver:model` aliases

`--node <token>` and `--chain <token,...>` (and `pipeline` in the task JSON) take `driver` or `driver:alias`.
`aliases.json` maps each alias to `{ "model", "effort" }`, which are passed to the CLI as `--model` and
`--effort`. Without an alias the `routing.json` model is used. Unknown drivers or aliases and unsafe table
entries fail closed (`invalid_alias`, `invalid_aliases`). `--node` runs exactly that node (no routing fallback)
and cannot be combined with `--chain`. `codex:<alias>` is a controller handoff whose output also carries
`model` and `effort`; codex is not allowed inside a chain. Set `SIGNALBOX_ALIASES` to use another table; if
`aliases.json` is absent the built-in defaults apply.

## Claim-check and state ledger

- Completed output is written to `<artifact_dir>/<task_id>.md` and the receipt gets `artifact_ptr`
  (`output` stays inline for compatibility). Relay hops still write `<task_id>_step<n>.md`.
- Each executed dispatch (not `--dry-run`, `--check` or `--finish`) appends one JSON row to the ledger,
  default `<parent of artifact_dir>/state.jsonl` (`~/.signalbox/state.jsonl`; `SIGNALBOX_STATE_LEDGER` or
  `state_ledger` in `config/local.json` override):
  `{ timestamp, task_id, node, lane, status, artifact_ptr, duration_ms }`.
  Artifact or ledger write failures never change the dispatch result; they add `artifact_error` or
  `ledger_error` to the receipt.

## Static-first context

Every external prompt is assembled in a fixed order so the prefix is byte-identical across tasks:

1. static rules: subagent policy line, then `PROTOCOL.md` and `AGENTS.md` from the install root (missing files are skipped);
2. static target files: task `target_files` (at most 16 paths, each at most 128 KiB, 512 KiB in total), de-duplicated and sorted,
   read relative to the working directory, symlinks and paths that leave it refused (`invalid_target_file`);
3. dynamic tail: `f:<previous artifact or ->`, `note:<director note or ->`, the wire contract (with the step number), then the work order.

Nothing task-specific appears before the tail marker.
