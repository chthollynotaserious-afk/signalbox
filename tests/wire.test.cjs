'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const wire = require(path.join(__dirname, '..', 'src', 'wire.cjs'));
const LINE = 'T3 s:OK f:src/a.js:+1/-0 v:P:2/2 e:- a:-';

test('strict lanes accept exactly one wire line and reject any text before it', () => {
  for (const lane of [null, 'code', 'review']) {
    assert.equal(wire.parseWire(LINE, { lane }).ok, true);
    assert.equal(wire.parseWire(`Done.\n${LINE}`, { lane }).ok, false);
    assert.equal(wire.parseWire(`${LINE}\nDone.`, { lane }).ok, false);
  }
  assert.deepEqual(wire.parseWire(LINE).warnings, []);
  assert.equal(wire.parseWire(LINE).note, '');
});

test('literature and storyboard lanes allow a director note before the final wire line', () => {
  for (const lane of ['literature', 'storyboard']) {
    const r = wire.parseWire(`Tightened the hook.  Kept the beat.\n\n${LINE}\n`, { lane });
    assert.equal(r.ok, true);
    assert.equal(r.line, LINE);
    assert.equal(r.note, 'Tightened the hook. Kept the beat.');
    assert.deepEqual(r.warnings, []);
  }
  assert.equal(wire.parseWire(LINE, { lane: 'storyboard' }).note, '');
});

test('director note length: 80 clean, 81-120 warns, over 120 is rejected', () => {
  const at = n => wire.parseWire(`${'x'.repeat(n)}\n${LINE}`, { lane: 'literature' });
  assert.deepEqual([at(80).ok, at(80).warnings], [true, []]);
  assert.deepEqual([at(81).ok, at(81).warnings], [true, ['director_note_over_80']]);
  assert.deepEqual([at(120).ok, at(120).warnings], [true, ['director_note_over_80']]);
  const over = at(121);
  assert.equal(over.ok, false);
  assert.equal(over.reason, wire.INVALID_WIRE_FORMAT);
  assert.equal(over.warning, 'director_note_over_120');
});

test('hybrid lanes still require a valid last line and reject fences, bad status and trailing prose', () => {
  const lane = 'literature';
  for (const text of [
    `note\n${LINE}\ntrailing`,
    '```\nnote\n```\nT1 s:DONE f:- v:- e:- a:-',
    `note with a fence \`\`\`\n${LINE}`,
    'only a note',
    `note\nT1 s:OK f:two words v:- e:- a:-`,
  ]) assert.equal(wire.parseWire(text, { lane }).ok, false, text);
});

test('contract prompt describes the hybrid note only for hybrid lanes', () => {
  assert.match(wire.wireContractPrompt(2, true, 'storyboard'), /director's note of at most 80 characters/);
  assert.match(wire.wireContractPrompt(2, true), /EXACTLY ONE line/);
  assert.match(wire.wireContractPrompt(2, true), /f: pointer above/);
  assert.match(wire.retryPrompt(1, false, 'CTX', 'literature'), /^RETRY_WIRE_ONLY: .*\n.*director's note/s);
});

test('gate passes the lane through, retries once and fails closed with e:WC@wire_gate', async () => {
  const hybrid = `Short note.\n${LINE}`;
  const ok = await wire.gate(async () => ({ output: hybrid }), 3, { lane: 'literature' });
  assert.equal(ok.ok, true);
  assert.equal(ok.wire.note, 'Short note.');
  let calls = 0;
  const strict = await wire.gate(async () => { calls++; return { output: hybrid }; }, 3);
  assert.equal(calls, 2);
  assert.equal(strict.ok, false);
  assert.equal(strict.block, 'T3 s:BLK f:- v:- e:WC@wire_gate a:-');
  assert.equal(wire.parseWire(strict.block).ok, true);
});
