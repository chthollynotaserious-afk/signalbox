'use strict';
// driver:model alias resolution. Node built-ins only.
//
// A token is `driver` or `driver:alias` (for example claude:haiku, agy:neon, codex:sol).
// aliases.json maps every alias to the exact CLI --model slug and --effort level.
// If aliases.json is missing (for example in a trimmed install) the built-in table is used.

const fs = require('node:fs');
const path = require('node:path');

const DRIVERS = ['claude', 'agy', 'codex'];
const EFFORTS = ['low', 'medium', 'high', 'default'];
const TOKEN_RE = /^([a-z0-9][a-z0-9_-]{0,31})(?::([a-z0-9][a-z0-9_-]{0,31}))?$/;
const MODEL_PATTERNS = {
  claude: /^(?:sonnet|haiku|opus|claude-(?:sonnet-(?:4-6|5|5-5)|haiku-5-5|opus-(?:4-[678]|5|5-5)))$/,
  agy: /^[a-z0-9][a-z0-9.-]*$/i,
  codex: /^[a-z0-9][a-z0-9._-]{0,63}$/i,
};

const DEFAULTS = Object.freeze(JSON.parse(JSON.stringify({
  claude: {
    haiku: { model: 'haiku', effort: 'low' },
    sonnet: { model: 'sonnet', effort: 'medium' },
    opus: { model: 'opus', effort: 'high' },
  },
  agy: {
    hydrogen: { model: 'gemini-4-hydrogen-low', effort: 'low' },
    neon: { model: 'gemini-4-neon-low', effort: 'low' },
    carbon: { model: 'gemini-4-carbon-low', effort: 'low' },
  },
  codex: {
    luna: { model: 'luna', effort: 'low' },
    sol: { model: 'sol', effort: 'medium' },
    astra: { model: 'astra', effort: 'high' },
  },
})));

function fail(reason) { throw new Error(reason); }

function validateTable(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('invalid_aliases');
  const table = {};
  for (const [driver, entries] of Object.entries(raw)) {
    if (!DRIVERS.includes(driver) || !entries || typeof entries !== 'object' || Array.isArray(entries)) fail('invalid_aliases');
    table[driver] = {};
    for (const [alias, entry] of Object.entries(entries)) {
      const ok = /^[a-z0-9][a-z0-9_-]{0,31}$/.test(alias) && entry && typeof entry === 'object' &&
        Object.keys(entry).every(k => k === 'model' || k === 'effort') &&
        typeof entry.model === 'string' && MODEL_PATTERNS[driver].test(entry.model) && EFFORTS.includes(entry.effort);
      if (!ok) fail('invalid_aliases');
      table[driver][alias] = { model: entry.model, effort: entry.effort };
    }
  }
  return table;
}

function loadAliases(file = process.env.SIGNALBOX_ALIASES || path.resolve(__dirname, '..', 'aliases.json')) {
  let text;
  try { text = fs.readFileSync(file, 'utf8').replace(/^﻿/, ''); }
  catch (e) {
    if (e.code === 'ENOENT') return validateTable(DEFAULTS);
    fail('invalid_aliases');
  }
  try { return validateTable(JSON.parse(text)); }
  catch (e) { return fail(/^[a-z_]+$/.test(e.message) ? e.message : 'invalid_aliases'); }
}

// isPlainDriver lets the caller accept extra un-aliased names (custom nodes) without a table entry.
function resolveToken(token, table, isPlainDriver = () => false) {
  const m = typeof token === 'string' ? TOKEN_RE.exec(token) : null;
  if (!m) fail('invalid_alias');
  const [, driver, alias] = m;
  if (!alias) {
    if (!DRIVERS.includes(driver) && !isPlainDriver(driver)) fail('invalid_alias');
    return { driver, alias: null, model: null, effort: null };
  }
  if (!DRIVERS.includes(driver) || !Object.hasOwn(table[driver] || {}, alias)) fail('invalid_alias');
  const { model, effort } = table[driver][alias];
  return { driver, alias, model, effort };
}

module.exports = { DRIVERS, DEFAULTS, TOKEN_RE, loadAliases, resolveToken, validateTable };
