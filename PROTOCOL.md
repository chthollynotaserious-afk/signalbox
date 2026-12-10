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
still invalid the chain halts with `T<n> s:BLK f:- v:- e:SY@wire_gate a:-`.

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

The wire gate applies to relay pipelines only; ordinary single dispatches keep their existing output contract.
