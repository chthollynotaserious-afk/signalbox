'use strict';
// Static-first context assembler. Node built-ins only.
//
// Prompt layout, in this exact order:
//   [1/3 STATIC] PROTOCOL.md + AGENTS.md rules
//   [2/3 STATIC] target file context
//   [3/3 DYNAMIC TAIL] f: pointer, director note, wire contract, current work order
// Everything above the tail depends only on the files, never on the task id, step number,
// note or work order, so repeated dispatches share a byte-identical prefix for prompt caching.

const fs = require('node:fs');
const path = require('node:path');

const MARK_RULES = '===== [1/3 STATIC: PROTOCOL + AGENTS RULES] =====';
const MARK_TARGETS = '===== [2/3 STATIC: TARGET FILE CONTEXT] =====';
const MARK_TAIL = '===== [3/3 DYNAMIC TAIL: f: + DIRECTOR NOTE + WORK ORDER] =====';
const MAX_TARGET_FILE_BYTES = 128 * 1024;
const MAX_TARGET_TOTAL_BYTES = 512 * 1024;
const RULE_FILES = ['PROTOCOL.md', 'AGENTS.md'];

function fail(reason) { throw new Error(reason); }

function loadRules(root) {
  const parts = [];
  for (const name of RULE_FILES) {
    try { parts.push(`--- ${name} ---\n${fs.readFileSync(path.join(root, name), 'utf8').replace(/^﻿/, '').trimEnd()}`); }
    catch (e) { if (e.code !== 'ENOENT') fail('invalid_rules_file'); }
  }
  return parts.join('\n');
}

// Reads task.target_files relative to cwd, refusing anything that resolves outside it.
// Sorted and de-duplicated so the same file set always yields the same bytes.
function loadTargets(cwd, list) {
  if (!list || !list.length) return [];
  const base = fs.realpathSync(cwd);
  let total = 0;
  return [...new Set(list)].sort().map(rel => {
    let real, text;
    try {
      real = fs.realpathSync(path.resolve(base, rel));
      if (path.relative(base, real).startsWith('..') || path.isAbsolute(path.relative(base, real))) fail('invalid_target_file');
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.size > MAX_TARGET_FILE_BYTES) fail('invalid_target_file');
      text = fs.readFileSync(real, 'utf8');
    } catch { fail('invalid_target_file'); }
    total += Buffer.byteLength(text);
    if (total > MAX_TARGET_TOTAL_BYTES) fail('invalid_target_file');
    return { path: rel, text };
  });
}

function assemble({ rules = '', targets = [], tail = {} }) {
  const { pointer = null, note = null, contract = '', order = '' } = tail;
  return [
    MARK_RULES,
    rules,
    MARK_TARGETS,
    ...targets.map(f => `--- file: ${f.path} ---\n${f.text.trimEnd()}`),
    MARK_TAIL,
    `f:${pointer ?? '-'}`,
    `note:${note ? String(note).replace(/\s+/g, ' ').trim() : '-'}`,
    ...(contract ? [contract] : []),
    order,
  ].join('\n');
}

module.exports = {
  MARK_RULES, MARK_TARGETS, MARK_TAIL, MAX_TARGET_FILE_BYTES, MAX_TARGET_TOTAL_BYTES,
  loadRules, loadTargets, assemble,
};
