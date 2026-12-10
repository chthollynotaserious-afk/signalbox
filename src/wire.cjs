'use strict';
// Micro-tagged wire protocol gate. Node built-ins only, no I/O.
//
// A worker reply is accepted only when it is exactly one line of the form
//   T<n> s:<OK|BLK|OS|RTY> f:<files> v:<verification> e:<error|-> a:<assumptions|->
// Anything else (prose, markdown fences, several lines, unknown status) is rejected.

const WIRE_RE = /^T\d+\s+s:(OK|BLK|OS|RTY)\s+f:[^\s]+\s+v:[^\s]+\s+e:[^\s]+\s+a:[^\s]+$/;
const MAX_WIRE_LENGTH = 2048;
const INVALID_WIRE_FORMAT = 'INVALID_WIRE_FORMAT';
const RETRY_WIRE_ONLY = 'RETRY_WIRE_ONLY';

// \s in WIRE_RE also matches line breaks, so single-line is enforced separately.
function parseWire(output) {
  if (typeof output !== 'string') return { ok: false, reason: INVALID_WIRE_FORMAT };
  const line = output.trim();
  if (!line || line.length > MAX_WIRE_LENGTH || /[\r\n\u2028\u2029]/.test(line) || !WIRE_RE.test(line)) {
    return { ok: false, reason: INVALID_WIRE_FORMAT };
  }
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
  };
}

// The line signalbox itself emits when the worker never produced a valid one.
function blockLine(n) {
  return `T${n} s:BLK f:- v:- e:SY@wire_gate a:-`;
}

function wireContractPrompt(n, hasArtifact) {
  return [
    `[signalbox wire contract, step ${n}] Reply with EXACTLY ONE line and nothing else: no prose, no markdown fences, no line breaks.`,
    `Format: T${n} s:<OK|BLK|OS|RTY> f:<files> v:<verification> e:<error|-> a:<assumptions|->`,
    'Every field is a single token without whitespace; use - for an empty field.',
    ...(hasArtifact ? ['The context below is the path of the previous step\'s artifact.'] : []),
  ].join('\n');
}

function retryPrompt(n, hasArtifact, context) {
  return `${RETRY_WIRE_ONLY}: your previous reply was ${INVALID_WIRE_FORMAT}.\n${wireContractPrompt(n, hasArtifact)}\n\n${context}`;
}

// call(attempt) runs the worker once and resolves to a driver result:
// { reason } on driver failure, otherwise { output }. The worker is asked at most
// twice: the original prompt, then one RETRY_WIRE_ONLY retry.
async function gate(call, n) {
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    last = await call(attempt);
    if (last.reason) return { ok: false, kind: 'driver', result: last, attempts: attempt + 1 };
    const wire = parseWire(last.output);
    if (wire.ok) return { ok: true, wire, result: last, attempts: attempt + 1 };
  }
  return { ok: false, kind: 'wire', result: last, attempts: 2, block: blockLine(n) };
}

module.exports = {
  WIRE_RE, MAX_WIRE_LENGTH, INVALID_WIRE_FORMAT, RETRY_WIRE_ONLY,
  parseWire, blockLine, wireContractPrompt, retryPrompt, gate,
};
