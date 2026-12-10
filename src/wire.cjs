'use strict';
// Micro-tagged wire protocol gate. Node built-ins only, no I/O.
//
// A worker reply is accepted only when its last non-empty line is of the form
//   T<n> s:<OK|BLK|OS|RTY> f:<files> v:<verification> e:<error|-> a:<assumptions|->
// and nothing precedes it. Lanes in HYBRID_LANES (literature, storyboard) may put a short
// director's note before that line: up to 80 characters is clean, 81-120 is accepted with a
// warning, more than 120 is rejected. Anything else (prose, markdown fences, unknown status)
// is rejected.

const WIRE_RE = /^T\d+\s+s:(OK|BLK|OS|RTY)\s+f:[^\s]+\s+v:[^\s]+\s+e:[^\s]+\s+a:[^\s]+$/;
const MAX_WIRE_LENGTH = 2048;
const HYBRID_LANES = ['literature', 'storyboard'];
const NOTE_SOFT_LIMIT = 80;
const NOTE_HARD_LIMIT = 120;
const INVALID_WIRE_FORMAT = 'INVALID_WIRE_FORMAT';
const RETRY_WIRE_ONLY = 'RETRY_WIRE_ONLY';

// \s in WIRE_RE also matches line breaks, so single-line is enforced separately.
function parseLine(line) {
  const [tag, status, files, verification, error, assumptions] = line.split(/\s+/);
  return {
    ok: true,
    line,
    task: Number(tag.slice(1)),
    status: status.slice(2),
    files: files.slice(2),
    verification: verification.slice(2),
    error: error.slice(2),
    assumptions: assumptions.slice(2),
    note: '',
    warnings: [],
  };
}

function parseWire(output, { lane = null } = {}) {
  const invalid = (extra = {}) => ({ ok: false, reason: INVALID_WIRE_FORMAT, ...extra });
  if (typeof output !== 'string') return invalid();
  const text = output.trim();
  if (!text || text.length > MAX_WIRE_LENGTH || /[\u2028\u2029]/.test(text)) return invalid();
  const lines = text.split(/\r?\n/);
  const last = lines.pop().trim();
  const before = lines.join(' ').replace(/\s+/g, ' ').trim();
  if (!WIRE_RE.test(last)) return invalid();
  const parsed = parseLine(last);
  if (!before) return parsed;
  if (!HYBRID_LANES.includes(lane) || before.includes('```')) return invalid();
  if (before.length > NOTE_HARD_LIMIT) return invalid({ warning: 'director_note_over_120' });
  parsed.note = before;
  if (before.length > NOTE_SOFT_LIMIT) parsed.warnings.push('director_note_over_80');
  return parsed;
}

// The line signalbox itself emits when the worker never produced a valid one.
function blockLine(n) {
  return `T${n} s:BLK f:- v:- e:WC@wire_gate a:-`;
}

function wireContractPrompt(n, hasArtifact, lane = null) {
  const hybrid = HYBRID_LANES.includes(lane);
  return [
    hybrid
      ? `[signalbox wire contract, step ${n}] Reply with an optional director's note of at most ${NOTE_SOFT_LIMIT} characters (1-2 sentences, no markdown fences), then, as the LAST line, exactly one wire line.`
      : `[signalbox wire contract, step ${n}] Reply with EXACTLY ONE line and nothing else: no prose, no markdown fences, no line breaks.`,
    `Format: T${n} s:<OK|BLK|OS|RTY> f:<files> v:<verification> e:<error|-> a:<assumptions|->`,
    'Every field is a single token without whitespace; use - for an empty field.',
    ...(hasArtifact ? ['The f: pointer above is the path of the previous step\'s artifact.'] : []),
  ].join('\n');
}

function retryPrompt(n, hasArtifact, context, lane = null) {
  return `${RETRY_WIRE_ONLY}: your previous reply was ${INVALID_WIRE_FORMAT}.\n${wireContractPrompt(n, hasArtifact, lane)}${context === undefined || context === '' ? '' : '\n\n' + context}`;
}

// call(attempt) runs the worker once and resolves to a driver result:
// { reason } on driver failure, otherwise { output }. The worker is asked at most
// twice: the original prompt, then one RETRY_WIRE_ONLY retry.
async function gate(call, n, { lane = null } = {}) {
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    last = await call(attempt);
    if (last.reason) return { ok: false, kind: 'driver', result: last, attempts: attempt + 1 };
    const wire = parseWire(last.output, { lane });
    if (wire.ok) return { ok: true, wire, result: last, attempts: attempt + 1 };
  }
  return { ok: false, kind: 'wire', result: last, attempts: 2, block: blockLine(n) };
}

module.exports = {
  WIRE_RE, MAX_WIRE_LENGTH, HYBRID_LANES, NOTE_SOFT_LIMIT, NOTE_HARD_LIMIT, INVALID_WIRE_FORMAT, RETRY_WIRE_ONLY,
  parseWire, blockLine, wireContractPrompt, retryPrompt, gate,
};
