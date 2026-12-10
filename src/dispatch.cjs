#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { extractPatch, prescreenPatch, patchContractPrompt } = require('./patch.cjs');
const wire = require('./wire.cjs');
const { loadAliases, resolveToken } = require('./aliases.cjs');
const contextAsm = require('./context.cjs');

function expandHome(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return targetPath;
  if (targetPath === '~') return os.homedir();
  if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
    return path.join(os.homedir(), targetPath.slice(2));
  }
  return targetPath;
}

function loadLocalConfig() {
  const localPath = process.env.SIGNALBOX_LOCAL_CONFIG
    ? expandHome(process.env.SIGNALBOX_LOCAL_CONFIG)
    : path.resolve(__dirname, '..', 'config', 'local.json');
  try {
    return JSON.parse(fs.readFileSync(localPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error('invalid_local_config');
  }
}

const localConfig = loadLocalConfig();
const caps = { codex: 2, claude: 1, agy: 1 };
const state = expandHome(process.env.SIGNALBOX_STATE_DIR || localConfig.state_dir || path.join(os.homedir(), '.signalbox', 'state'));
const treeRoot = expandHome(process.env.SIGNALBOX_WORKTREE_ROOT || localConfig.worktree_root || path.join(os.homedir(), '.signalbox', 'worktrees'));
const artifactDir = expandHome(process.env.SIGNALBOX_ARTIFACT_DIR || localConfig.artifact_dir || path.join(os.homedir(), '.signalbox', 'artifacts'));
const ledgerFile = expandHome(process.env.SIGNALBOX_STATE_LEDGER || localConfig.state_ledger || path.join(path.dirname(artifactDir), 'state.jsonl'));
const routingFile = expandHome(process.env.SIGNALBOX_ROUTING_CONFIG || path.resolve(__dirname, '..', 'config', 'routing.json'));
const customNodesFile = expandHome(process.env.SIGNALBOX_CUSTOM_NODES_CONFIG || localConfig.custom_nodes_config || path.resolve(__dirname, '..', 'config', 'nodes.custom.json'));

const sleep = ms => new Promise(done => setTimeout(done, ms));
const tokenPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const customNodeNamePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const lanePattern = /^[a-z][a-z0-9_-]{0,31}$/;
const rulesRoot = path.resolve(__dirname, '..');
let aliasTable = null;

function fail(reason) { throw new Error(reason); }
function check(ok, reason) { if (!ok) fail(reason); }
function read(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function atomic(file, data) {
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(data, null, 2), { flag: 'wx' });
  fs.renameSync(temp, file);
}

const LOCK_OWNER_FILE = 'owner.json';
const LOCK_NO_OWNER_STALE_MS = 10000;
const LOCK_MAX_AGE_MS = 60000;
const DEFAULT_HANDOFF_TTL_MS = 4 * 3600000;

// Linux only: true while any non-zombie process is left in process group pgid. kill(-pgid, 0)
// also succeeds for zombies, which pile up when PID 1 of a container never reaps orphans.
function groupHasLiveMember(pgid) {
  let names;
  try { names = fs.readdirSync('/proc'); } catch { return true; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    try { stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(rest[2]) === pgid && rest[0] !== 'Z') return true;
  }
  return false;
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

function lockOwner(lock) {
  try { return JSON.parse(fs.readFileSync(path.join(lock, LOCK_OWNER_FILE), 'utf8')); }
  catch { return null; }
}

// A lock is stale when its owner process is gone, it outlived any sane critical
// section, or it never got an owner file (crash between mkdir and write).
function lockIsStale(lock, owner) {
  if (owner) return !pidAlive(owner.pid) || !(Date.now() - owner.at <= LOCK_MAX_AGE_MS);
  try { return Date.now() - fs.statSync(lock).mtimeMs > LOCK_NO_OWNER_STALE_MS; }
  catch { return false; }
}

function reclaimStaleLock(lock) {
  const owner = lockOwner(lock);
  if (!lockIsStale(lock, owner)) return false;
  // rename is atomic: only one contender can move the directory away.
  const moved = lock + '.stale-' + randomUUID();
  try { fs.renameSync(lock, moved); } catch { return false; }
  if (lockOwner(moved)?.token !== owner?.token) {
    // The lock was re-acquired between our check and the rename: put it back.
    try { fs.renameSync(moved, lock); return false; } catch {}
  }
  fs.rmSync(moved, { recursive: true, force: true });
  return true;
}

async function locked(fn) {
  fs.mkdirSync(state, { recursive: true });
  const lock = path.join(state, '.state-lock');
  const waitMs = Number.isSafeInteger(Number(process.env.SIGNALBOX_LOCK_TIMEOUT_MS)) && Number(process.env.SIGNALBOX_LOCK_TIMEOUT_MS) > 0
    ? Number(process.env.SIGNALBOX_LOCK_TIMEOUT_MS) : 5000;
  const until = Date.now() + waitMs;
  for (;;) {
    try { fs.mkdirSync(lock); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (reclaimStaleLock(lock)) continue;
      check(Date.now() < until, 'state_lock_busy');
      await sleep(20);
    }
  }
  try {
    fs.writeFileSync(path.join(lock, LOCK_OWNER_FILE), JSON.stringify({ pid: process.pid, at: Date.now(), token: randomUUID() }));
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function validateSubagentPolicy(raw) {
  if (raw === undefined) return { mode: 'capped', max_per_session: 1, allow_unbounded: false };
  check(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid_subagent_policy');
  check(['capped', 'unbounded'].includes(raw.mode), 'invalid_subagent_policy');
  if (raw.mode === 'unbounded') {
    check(raw.allow_unbounded === true, 'unsafe_subagent_policy');
    return { mode: 'unbounded', max_per_session: null, allow_unbounded: true };
  }
  check(raw.allow_unbounded === undefined || typeof raw.allow_unbounded === 'boolean', 'invalid_subagent_policy');
  check(Number.isInteger(raw.max_per_session) && raw.max_per_session >= 0 && raw.max_per_session <= 8, 'invalid_subagent_policy');
  return { mode: 'capped', max_per_session: raw.max_per_session, allow_unbounded: false };
}

function subagentGuardLabel(policy) {
  // The cap is a prompt hint, not a runtime-enforced limit, so the trace says so.
  return policy.mode === 'unbounded' ? 'bypassed' : 'hint:' + policy.max_per_session;
}

function applySubagentPolicy(payload, policy) {
  if (policy.mode === 'unbounded') return payload;
  const rule = policy.max_per_session === 0
    ? 'Do not spawn internal subagents during this session.'
    : `Spawn at most ${policy.max_per_session} internal ${policy.max_per_session === 1 ? 'subagent' : 'subagents'} during this session.`;
  return `[signalbox subagent_policy: mode=capped, max_per_session=${policy.max_per_session} — ${rule}]\n\n${payload}`;
}

function validateRateLimit(raw) {
  if (raw === undefined) return { enabled: false, max_dispatches_per_hour: 30 };
  check(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid_rate_limit');
  check(typeof raw.enabled === 'boolean', 'invalid_rate_limit');
  check(Number.isInteger(raw.max_dispatches_per_hour) && raw.max_dispatches_per_hour > 0 && raw.max_dispatches_per_hour <= 10000, 'invalid_rate_limit');
  return { enabled: raw.enabled, max_dispatches_per_hour: raw.max_dispatches_per_hour };
}

function loadCustomNodes(inlineNodes) {
  let fileMap = {};
  if (fs.existsSync(customNodesFile)) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(customNodesFile, 'utf8').replace(/^\uFEFF/, '')); }
    catch { fail('invalid_custom_nodes_config'); }
    check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'invalid_custom_nodes_config');
    fileMap = Object.hasOwn(parsed, 'custom_nodes') ? parsed.custom_nodes : parsed;
    check(fileMap && typeof fileMap === 'object' && !Array.isArray(fileMap), 'invalid_custom_nodes_config');
  }
  if (inlineNodes !== undefined) {
    check(inlineNodes && typeof inlineNodes === 'object' && !Array.isArray(inlineNodes), 'invalid_custom_node');
  }
  const merged = { ...fileMap, ...(inlineNodes ?? {}) };
  const result = {};
  for (const [name, def] of Object.entries(merged)) {
    check(customNodeNamePattern.test(name) && !Object.hasOwn(caps, name), 'invalid_custom_node');
    check(def && typeof def === 'object' && !Array.isArray(def), 'invalid_custom_node');
    check(def.driver === undefined || def.driver === 'generic-cli', 'invalid_custom_node');
    const slots = def.slots ?? 1;
    check(Number.isInteger(slots) && slots >= 1 && slots <= 2, 'invalid_custom_node');
    result[name] = { ...def, driver: 'generic-cli', slots };
  }
  return result;
}

function isKnownNode(node, c) {
  return Object.hasOwn(caps, node) || Boolean(c?.custom_nodes && Object.hasOwn(c.custom_nodes, node));
}

function slotCap(node, c) {
  return Object.hasOwn(caps, node) ? caps[node] : (c?.custom_nodes?.[node]?.slots ?? 1);
}

// Defaults match the original hard-coded values; every field is user-configurable
// in routing.json inside the bounds below.
const CAP_BOUNDS = { codex: [1, 4], claude: [1, 2], agy: [1, 2] };
const MODEL_EFFORTS = ['low', 'medium', 'high', 'default'];
const CLAUDE_MODEL_PATTERN = /^(?:sonnet|haiku|opus|claude-(?:sonnet-(?:4-6|5|5-5)|haiku-5-5|opus-(?:4-[678]|5|5-5)))$/;
const AGY_MODEL_PATTERN = /^[a-z0-9][a-z0-9.-]*$/i;
const SUBSCRIPTION_PATTERN = /^[a-z0-9_-]{1,32}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

function applyLimits(limits) {
  check(limits && typeof limits === 'object' && !Array.isArray(limits), 'unsafe_limits');
  for (const [n, [min, max]] of Object.entries(CAP_BOUNDS)) {
    const v = limits[n] ?? { codex: 2, claude: 1, agy: 1 }[n];
    check(Number.isInteger(v) && v >= min && v <= max, 'unsafe_limits');
    caps[n] = v;
  }
}

function validateNodeSettings(nodes) {
  const claude = nodes?.claude, agy = nodes?.agy;
  check(claude && typeof claude === 'object' && agy && typeof agy === 'object', 'unsafe_driver_settings');
  claude.model = claude.model ?? 'sonnet';
  claude.effort = claude.effort ?? 'medium';
  claude.allowed_subscription_types = claude.allowed_subscription_types ?? ['pro'];
  claude.unknown_quota = claude.unknown_quota ?? 'allow';
  const subs = claude.allowed_subscription_types;
  check(
    ['allow', 'block'].includes(claude.unknown_quota) &&
    typeof claude.model === 'string' && CLAUDE_MODEL_PATTERN.test(claude.model) &&
    MODEL_EFFORTS.includes(claude.effort) &&
    Array.isArray(subs) && subs.length >= 1 && subs.length <= 8 &&
    subs.every(s => typeof s === 'string' && SUBSCRIPTION_PATTERN.test(s)) &&
    (claude.verified_version === undefined || (typeof claude.verified_version === 'string' && VERSION_PATTERN.test(claude.verified_version))),
    'unsafe_driver_settings'
  );
  agy.model = agy.model ?? 'gemini-4-hydrogen-low';
  agy.effort = agy.effort ?? 'low';
  check(
    typeof agy.model === 'string' && AGY_MODEL_PATTERN.test(agy.model) &&
    MODEL_EFFORTS.includes(agy.effort) &&
    (agy.verified_version === undefined || (typeof agy.verified_version === 'string' && VERSION_PATTERN.test(agy.verified_version))) &&
    agy.useG1Credits === false, // never configurable: billing safety
    'unsafe_driver_settings'
  );
}

function config() {
  check(fs.existsSync(routingFile), 'missing_routing_config');
  const c = read(routingFile);
  applyLimits(c.limits);
  validateNodeSettings(c.nodes);
  const handoffTtl = c.handoff_lease_ttl_ms ?? DEFAULT_HANDOFF_TTL_MS;
  check(Number.isInteger(handoffTtl) && handoffTtl >= 60000 && handoffTtl <= 7 * 86400000, 'invalid_handoff_ttl');
  c.handoff_lease_ttl_ms = handoffTtl;
  c.subagent_policy = validateSubagentPolicy(c.subagent_policy);
  c.orchestrator_rate_limit = validateRateLimit(c.orchestrator_rate_limit);
  c.custom_nodes = loadCustomNodes(c.custom_nodes);
  check(['normal', 'conserve_codex'].includes(c.budget_mode), 'invalid_budget_mode');
  for (const intent of Object.keys(c.intents)) {
    const limit = c.timeout_ms[intent];
    const max = ['deep_analysis', 'code_implement'].includes(intent) ? 360000 : 240000;
    check(Number.isInteger(limit) && limit > 0 && limit <= max, 'unsafe_timeout');
  }
  const until = c.nodes.agy.manual_quota_override_until;
  check(
    until == null || (
      typeof until === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(until) &&
      Number.isFinite(Date.parse(until))
    ),
    'invalid_quota_override'
  );
  check(Number.isInteger(c.cooldown_ms) && c.cooldown_ms > 0 && c.cooldown_ms <= 86400000, 'unsafe_cooldown');
  for (const chain of Object.values(c.intents)) {
    check(
      Array.isArray(chain) &&
      chain.at(-1) === 'codex' &&
      chain.every(n => isKnownNode(n, c)) &&
      new Set(chain).size === chain.length,
      'invalid_chain'
    );
  }
  return c;
}

function validRelPath(p) {
  return typeof p === 'string' && p.length < 260 && p.split('/').every(part =>
    part && !/[<>:"\\|?*\x00-\x1f]/.test(part) && !/[ .]$/.test(part) &&
    !/^\.git(?:$|~)/i.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)
  );
}

function validate(t, c) {
  check(t && typeof t === 'object' && typeof t.task_id === 'string' && idPattern.test(t.task_id), 'invalid_task_id');
  check(typeof t.intent === 'string' && Object.hasOwn(c.intents, t.intent), 'invalid_intent');
  check(typeof t.context_payload === 'string' && t.context_payload.trim() && Buffer.byteLength(t.context_payload) <= 512 * 1024, 'invalid_context');
  check(typeof t.require_write === 'boolean' && Array.isArray(t.allowed_paths) && t.allowed_paths.length <= 128, 'invalid_scope');
  for (const p of t.allowed_paths) check(validRelPath(p), 'invalid_path');
  check(t.lane === undefined || (typeof t.lane === 'string' && lanePattern.test(t.lane)), 'invalid_lane');
  check(t.director_note === undefined || (typeof t.director_note === 'string' && t.director_note.length <= 200 && !/[\x00-\x08\x0b-\x1f]/.test(t.director_note)), 'invalid_director_note');
  check(t.target_files === undefined || (Array.isArray(t.target_files) && t.target_files.length <= 16 && t.target_files.every(validRelPath)), 'invalid_target_file');
  check(!t.require_write || t.allowed_paths.length > 0, 'empty_write_scope');
  check(t.deliver_patch === undefined || typeof t.deliver_patch === 'boolean', 'invalid_scope');
  // Patch delivery is the read-only way to get code out of an external node: it needs a scope
  // to check against and cannot be combined with a local write task.
  check(!t.deliver_patch || (!t.require_write && t.allowed_paths.length > 0), 'invalid_patch_request');
}

function health(c) {
  const file = path.join(state, 'node-health.json');
  if (!fs.existsSync(file)) atomic(file, {});
  const h = read(file);
  check(h && typeof h === 'object' && !Array.isArray(h), 'invalid_health');
  for (const [n, v] of Object.entries(h)) {
    check(isKnownNode(n, c) && Number.isSafeInteger(v?.until) && typeof v.reason === 'string', 'invalid_health');
  }
  return h;
}

// Quarantined leases (a driver tree that could not be proven dead) are never
// reclaimed automatically. Driver leases die with their dispatch process;
// controller handoff leases outlive it, so they expire by TTL instead.
function leaseIsStale(data, c) {
  if (!data || typeof data !== 'object' || data.quarantined === true) return false;
  if (data.handoff === true || Array.isArray(data.allowed_paths)) {
    const at = Number.isFinite(data.handoff_at) ? data.handoff_at : Date.parse(data.started);
    return Number.isFinite(at) && Date.now() - at > c.handoff_lease_ttl_ms;
  }
  return !pidAlive(data.pid);
}

function reclaimStaleLease(file, c) {
  let data;
  try { data = read(file); } catch { return null; }
  if (!leaseIsStale(data, c)) return null;
  try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') return null; }
  // The worktree of an abandoned handoff is left in place: it may hold unreviewed work.
  return { abandoned_worktree: data.tree?.worktree ?? null };
}

function acquire(node, t, c) {
  const h = health(c);
  if (h[node]?.until > Date.now()) return { reason: 'cooldown' };
  const dir = path.join(state, 'leases');
  fs.mkdirSync(dir, { recursive: true });
  const maxSlots = slotCap(node, c);
  let reclaimed = null;
  for (let i = 0; i < maxSlots; i++) {
    const file = path.join(dir, node + '-' + i + '.json');
    if (fs.existsSync(file)) {
      reclaimed = reclaimStaleLease(file, c);
      if (!reclaimed) continue;
    }
    const data = { node, token: randomUUID(), task_id: t.task_id, pid: process.pid, started: new Date().toISOString() };
    atomic(file, data);
    return { file, data, reclaimed };
  }
  return { reason: 'busy' };
}

function release(lease) {
  check(read(lease.file).token === lease.data.token, 'lease_owner_mismatch');
  fs.unlinkSync(lease.file);
}

function consumeHourlyRateLimit(limit) {
  const file = path.join(state, 'orchestrator-rate.json');
  if (!fs.existsSync(file)) atomic(file, { timestamps: [] });
  const data = read(file);
  check(data && typeof data === 'object' && !Array.isArray(data) && Array.isArray(data.timestamps), 'invalid_rate_limit_state');
  const now = Date.now();
  const cutoff = now - 3600000;
  const recent = data.timestamps.filter(ts => Number.isSafeInteger(ts) && ts > cutoff && ts <= now + 60000);
  if (recent.length >= limit.max_dispatches_per_hour) {
    atomic(file, { timestamps: recent });
    return { allowed: false, count: recent.length };
  }
  recent.push(now);
  atomic(file, { timestamps: recent });
  return { allowed: true, count: recent.length };
}

function git(cwd, args) {
  const nullHooks = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const r = spawnSync('git', ['-c', `core.hooksPath=${nullHooks}`, '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  check(r.status === 0, 'git_operation_failed');
  return r.stdout.trimEnd();
}

// Cheap fingerprint of the main checkout (HEAD + size/mtime of every modified or
// untracked file), used to detect writes made outside the detached worktree.
function mainRepoFingerprint() {
  const repo = git(process.cwd(), ['rev-parse', '--show-toplevel']);
  const hash = require('node:crypto').createHash('sha256');
  hash.update(git(repo, ['rev-parse', 'HEAD']) + '\n');
  const files = git(repo, ['ls-files', '-m', '-o', '--exclude-standard', '-z']).split('\0').filter(Boolean).sort();
  const own = [state, treeRoot].map(p => path.resolve(p) + path.sep);
  for (const file of files.slice(0, 20000)) {
    const abs = path.resolve(repo, file);
    if (own.some(prefix => (abs + path.sep).startsWith(prefix))) continue; // signalbox's own state/worktrees
    try {
      const s = fs.statSync(abs);
      hash.update(file + '\0' + s.size + '\0' + s.mtimeMs + '\n');
    } catch { hash.update(file + '\0gone\n'); }
  }
  return hash.digest('hex');
}

function allocateTree(root = treeRoot) {
  const repo = git(process.cwd(), ['rev-parse', '--show-toplevel']);
  const base = git(repo, ['rev-parse', '--verify', 'HEAD']);
  const dir = path.join(root, 'dispatch-' + randomUUID(), path.basename(repo));
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(repo, ['worktree', 'add', '--detach', dir, base]);
  return { worktree: dir, base };
}

function removeTree(worktreeDir) {
  if (!worktreeDir) return;
  try {
    const commonDir = git(worktreeDir, ['rev-parse', '--git-common-dir']);
    const repo = path.resolve(worktreeDir, commonDir, '..');
    git(repo, ['worktree', 'remove', '--force', worktreeDir]);
  } catch {
    try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch {}
  }
  try { fs.rmdirSync(path.dirname(worktreeDir)); } catch {}
}

function diff(tree, allowed) {
  const changed = git(tree.worktree, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', tree.base, '--']).split('\0').filter(Boolean);
  const added = git(tree.worktree, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  const outside = [...changed, ...added].filter(p => !allowed.some(a => p === a || p.startsWith(a + '/')));
  return {
    ...tree,
    stat: git(tree.worktree, ['diff', '--no-ext-diff', '--stat', tree.base, '--']),
    changed,
    untracked: added,
    outside_scope: outside,
  };
}

// Applies an external node's candidate patch inside a throwaway detached worktree and
// reports what it really changed. Nothing is ever applied to the main checkout: the
// controller receives the patch plus this verdict and decides.
function verifyPatch(outputText, allowed) {
  const invalid = (reason, extra = {}) => ({ type: 'patch', valid: false, reason, files: [], outside_scope: [], ...extra });
  const patch = extractPatch(outputText);
  if (patch === null) return invalid('no_patch_found');
  const screen = prescreenPatch(patch);
  if (!screen.ok) return invalid(screen.reason);
  let tree;
  try { tree = allocateTree(); } catch { return invalid('worktree_unavailable'); }
  const patchFile = path.join(path.dirname(tree.worktree), 'candidate.patch');
  try {
    fs.writeFileSync(patchFile, patch, 'utf8');
    const applied = spawnSync('git', ['apply', '--whitespace=nowarn', patchFile], {
      cwd: tree.worktree, encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    if (applied.status !== 0) return invalid('apply_failed', { detail: String(applied.stderr ?? '').trim().slice(0, 400) });
    const d = diff(tree, allowed);
    const files = [...d.changed, ...d.untracked];
    const valid = d.outside_scope.length === 0 && files.length > 0;
    return {
      type: 'patch', valid, ...(valid ? {} : { reason: files.length ? 'outside_scope' : 'empty_patch' }),
      patch, sha256: require('node:crypto').createHash('sha256').update(patch).digest('hex'),
      base: tree.base, files, stat: d.stat, outside_scope: d.outside_scope,
    };
  } catch {
    return invalid('verification_error');
  } finally {
    try { fs.unlinkSync(patchFile); } catch {}
    removeTree(tree.worktree);
  }
}

function driver(node, c, input, probe, timeout, workdir = null, sel = null) {
  const isCustom = Boolean(c.custom_nodes && Object.hasOwn(c.custom_nodes, node));
  const isClaude = node === 'claude';
  const file = path.join('drivers', isCustom ? 'generic-cli.cjs' : (isClaude ? 'claude-cli.cjs' : 'agy-cli.cjs'));
  let args;
  let tmpCfg = null;
  let model, effort, override;
  if (isCustom) {
    tmpCfg = path.join(os.tmpdir(), 'signalbox-node-' + randomUUID() + '.json');
    fs.writeFileSync(tmpCfg, JSON.stringify(c.custom_nodes[node]), { mode: 0o600 });
    args = [path.join(__dirname, file), '--config-file', tmpCfg, '--dispatch-timeout-ms', String(timeout)];
    if (workdir) args.push('--workdir', workdir);
    if (probe) args.push('--check');
    else args.push('--credits-off-confirmed');
  } else {
    ({ model, effort } = sel ?? c.nodes[node]);
    args = [path.join(__dirname, file), '--model', model, '--effort', effort];
    args.push('--dispatch-timeout-ms', String(timeout));
    override = c.nodes.agy.manual_quota_override_until;
    if (!isClaude && Date.parse(override) > Date.now()) args.push('--manual-quota-override-until', override);
    if (!isClaude && c.nodes.agy.verified_version) args.push('--verified-version', c.nodes.agy.verified_version);
    if (probe) args.push('--check');
    else if (isClaude) args.push('--credits-off-confirmed');
    if (isClaude) {
      args.push('--allowed-subscription-types', c.nodes.claude.allowed_subscription_types.join(','));
      args.push('--unknown-quota', c.nodes.claude.unknown_quota);
      if (c.nodes.claude.verified_version) args.push('--verified-version', c.nodes.claude.verified_version);
    }
  }
  const cleanupTmp = () => {
    if (tmpCfg) {
      try { fs.unlinkSync(tmpCfg); } catch {}
      tmpCfg = null;
    }
  };
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, {
      cwd: __dirname, windowsHide: true, detached: process.platform !== 'win32', stdio: 'pipe',
    });
    let stdout = '', stderr = '', stopped = '', size = 0;
    let treeKilled = false;
    function stop(reason) {
      if (stopped) return;
      stopped = reason;
      if (process.platform === 'win32' && child.pid) {
        const systemRoot = process.env.SystemRoot || 'C:\\Windows';
        const killed = spawnSync(path.join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true, timeout: 5000, stdio: 'ignore',
        });
        treeKilled = killed.status === 0;
      } else if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          treeKilled = true;
        } catch (e) {
          treeKilled = e.code === 'ESRCH';
        }
      }
      if (!treeKilled) {
        child.kill();
        cleanupTmp();
        resolve({ reason, code: null, quarantine: true });
      }
    }
    const timer = setTimeout(() => stop('timeout'), timeout);
    function collect(chunk, isOut) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) return stop('receipt_too_large');
      if (isOut) stdout += chunk; else stderr += chunk;
    }
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', s => collect(s, true)); child.stderr.on('data', s => collect(s, false));
    child.stdin.on('error', () => {});
    child.on('error', () => { clearTimeout(timer); cleanupTmp(); resolve({ reason: 'spawn_failed', code: null }); });
    child.on('close', async code => {
      clearTimeout(timer);
      cleanupTmp();
      if (stopped) {
        let gone = false;
        const target = process.platform === 'win32' ? child.pid : -child.pid;
        const deadline = Date.now() + 500;
        for (;;) {
          try { process.kill(target, 0); }
          catch (e) { gone = e.code === 'ESRCH'; break; }
          if (process.platform === 'linux' && !groupHasLiveMember(child.pid)) { gone = true; break; }
          if (Date.now() >= deadline) break;
          await sleep(10);
        }
        const reclaimed = treeKilled && gone;
        return resolve({ code, reason: stopped, quarantine: !reclaimed, reclaimed });
      }
      let r; try { r = JSON.parse(stdout); } catch {}
      if (isCustom) {
        if (probe && code === 0 && r?.status === 'SUCCESS') return resolve({ code, output: r });
        if (!probe && code === 0 && r?.exitCode === 0 && r?.status === 'SUCCESS' && typeof r.response === 'string' && r.response.trim()) {
          return resolve({ code, output: r.response });
        }
      } else {
        if (probe && code === 0 && r?.model === model && r.effort === effort && typeof r.cliVersion === 'string') {
          const passed = isClaude
            ? r.loggedIn === true && r.authMethod === 'claude.ai' && r.apiProvider === 'firstParty' && c.nodes.claude.allowed_subscription_types.includes(r.subscriptionType)
            : r.status === 'SUCCESS' && (
              r.quota?.some(g => g.remaining?.some(b => b.fraction > 0)) ||
              (override && r.manualQuotaOverrideUntil === override && Date.parse(override) > Date.now())
            );
          if (passed) return resolve({ code, output: r, override: r.manualQuotaOverrideUntil });
        }
        const ok = !probe && code === 0 && r?.exitCode === 0 && (
          isClaude
            ? r.stdoutJson?.type === 'result' && r.stdoutJson.subtype === 'success' && r.stdoutJson.is_error === false
            : r.status === 'SUCCESS'
        );
        const output = isClaude ? r?.stdoutJson?.result : r?.response;
        if (ok && typeof output === 'string' && output.trim()) return resolve({ code, output, override: r.manualQuotaOverrideUntil });
      }
      const diagnostic = [stderr, r?.status, r?.stdoutJson?.result, r?.spawnError?.code].join(' ');
      const reason = /prompt too large/i.test(diagnostic)
        ? 'prompt_too_large'
        : /\.cmd\/\.bat shims/i.test(diagnostic)
          ? 'invalid_node_config'
          : /unverified placeholder/i.test(diagnostic)
        ? 'unverified_node_config'
        : /billing_guard|credits-off-confirmed/i.test(diagnostic)
          ? 'billing_unconfirmed'
          : /quota|rate.limit|429|resource exhausted/i.test(diagnostic)
            ? 'rate_limited'
            : /timedout|timeout|deadline exceeded/i.test(diagnostic) ? 'timeout' : 'driver_failed';
      resolve({ code, reason, quarantine: reason === 'timeout' || code === null || (code !== 0 && !r && !stderr.trim()) });
    });
    child.stdin.end(input);
  });
}

function receipt(status, node_used, fallback_triggered, exit_reason, output = null, artifacts = []) {
  return { status, node_used, fallback_triggered, exit_reason, output, artifacts };
}

function staticContext(t) {
  return { rules: contextAsm.loadRules(rulesRoot), targets: contextAsm.loadTargets(process.cwd(), t.target_files) };
}

// Prefix (subagent policy, rules, target files) never depends on the task; the tail does.
function buildPrompt(st, c, tail) {
  return applySubagentPolicy(contextAsm.assemble({ rules: st.rules, targets: st.targets, tail }), c.subagent_policy);
}

function writeArtifactFile(name, text) {
  fs.mkdirSync(artifactDir, { recursive: true });
  const file = path.join(artifactDir, name);
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
  fs.renameSync(temp, file);
  return file;
}

// Claim-check: the heavy output lives in <artifact_dir>/<task_id>.md and the receipt carries
// the pointer. Literature/storyboard lanes may also keep a <=200-char <task_id>.meta.json.
function claimCheck(taskId, text, lane, note) {
  const file = writeArtifactFile(`${taskId}.md`, text + '\n');
  if (note && wire.HYBRID_LANES.includes(lane)) {
    let n = note;
    let json = JSON.stringify({ lane, note: n });
    while (json.length > 200 && n) {
      n = n.slice(0, Math.max(0, n.length - (json.length - 200)));
      json = JSON.stringify({ lane, note: n });
    }
    writeArtifactFile(`${taskId}.meta.json`, json);
  }
  return file;
}

function appendLedger(row) {
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.appendFileSync(ledgerFile, JSON.stringify(row) + '\n');
}

async function route(t, c, opts, decisions) {
  const conserve = c.budget_mode === 'conserve_codex' && ['code_implement', 'deep_analysis'].includes(t.intent);
  if (conserve && t.require_write) return receipt('split_required', null, false, 'delegate_readonly_patch_first');
  if (c.orchestrator_rate_limit.enabled && !opts['dry-run'] && !opts.check) {
    const rate = await locked(() => consumeHourlyRateLimit(c.orchestrator_rate_limit));
    if (!rate.allowed) return receipt('quota_guard_tripped', null, false, 'orchestrator_rate_limit_exceeded');
  }
  const spec = opts.$spec ?? null;
  const side = opts.$side ?? { note: null, warnings: [] };
  const chain = spec ? [spec.driver] : [...c.intents[t.intent]];
  if (!spec && conserve && !chain.includes('agy')) chain.splice(-1, 0, 'agy');
  const wired = !opts.check && !opts['raw-output'] && !t.deliver_patch;
  let staticCtx = null;
  for (const [i, node] of chain.entries()) {
    const step = { node };
    decisions.push(step);
    const sel = spec?.alias ? { model: spec.model, effort: spec.effort } : null;
    const isCustom = Boolean(c.custom_nodes && Object.hasOwn(c.custom_nodes, node));
    if (node === 'codex' && conserve && !opts.check) { step.reason = 'codex_budget_reserved'; continue; }
    if (node !== 'codex') {
      if (t.require_write) { step.reason = 'local_write_only'; continue; }
      const authorized = isCustom
        ? Boolean(opts['allow-custom'] || (opts['allow-node'] || []).includes(node))
        : Boolean(opts['allow-' + node]);
      if (!authorized) { step.reason = 'recipient_not_authorized'; continue; }
      if (!opts.check && (node === 'claude' || isCustom) && !opts['credits-off-confirmed']) { step.reason = 'billing_unconfirmed'; continue; }
    }
    if (opts['dry-run']) {
      step.reason = 'simulated';
      return receipt('dry_run', node, i > 0, step.reason);
    }
    if (opts.check && node === 'codex') {
      step.reason = 'local_controller_available';
      return receipt('checked', node, i > 0, step.reason);
    }
    if (node !== 'codex' && !opts.check) staticCtx ??= staticContext(t);
    const lease = await locked(() => acquire(node, t, c));
    if (lease.reason) { step.reason = lease.reason; continue; }
    if (lease.reclaimed) step.stale_lease_reclaimed = lease.reclaimed;
    if (node === 'codex') {
      let tree;
      try {
        if (t.require_write) tree = allocateTree();
        const artifacts = tree ? [diff(tree, t.allowed_paths)] : [];
        await locked(() => atomic(lease.file, { ...lease.data, handoff: true, handoff_at: Date.now(), tree, allowed_paths: t.allowed_paths }));
        step.reason = 'controller_handoff';
        return receipt('handoff_required', node, i > 0, step.reason, { lease_token: lease.data.token, ...(sel ?? {}) }, artifacts);
      } catch (e) {
        await locked(() => release(lease));
        step.reason = 'handoff_failed';
        return receipt('failed', node, i > 0, step.reason, null, tree ? [tree] : []);
      }
    }
    const body = t.deliver_patch ? patchContractPrompt(t.allowed_paths) + '\n\n' + t.context_payload : t.context_payload;
    const prompt = attempt => buildPrompt(staticCtx, c, {
      pointer: null, note: t.director_note ?? null, order: body,
      contract: wired ? (attempt === 0 ? wire.wireContractPrompt(1, false, opts.lane) : wire.retryPrompt(1, false, '', opts.lane)) : '',
    });
    const timeoutMs = Math.min(c.timeout_ms[t.intent], opts['timeout-ms'] ?? Infinity);
    let customTree = null;
    let mainBefore = null;
    if (isCustom && !opts.check) {
      try {
        customTree = allocateTree();
        mainBefore = mainRepoFingerprint();
      } catch {
        if (customTree) removeTree(customTree.worktree);
        await locked(() => release(lease));
        step.reason = 'worktree_unavailable';
        continue;
      }
    }
    let result, g = null;
    try {
      if (wired) {
        g = await wire.gate(attempt => driver(node, c, prompt(attempt), false, timeoutMs, customTree ? customTree.worktree : null, sel), 1, { lane: opts.lane });
        result = g.result;
      } else {
        result = await driver(node, c, opts.check ? '' : prompt(0), opts.check, timeoutMs, customTree ? customTree.worktree : null, sel);
      }
    } finally {
      if (customTree) removeTree(customTree.worktree);
    }
    // Detective control: a custom CLI is not sandboxed, so notice if it touched the main checkout.
    if (customTree && mainBefore !== null && mainRepoFingerprint() !== mainBefore) {
      result = { code: result.code, reason: 'main_repo_modified', quarantine: Boolean(result.quarantine) };
    }
    step.exit_code = result.code;
    if (result.override) step.manual_quota_override_until = result.override;
    if (result.reclaimed) step.tree_terminated = true;
    step.reason = result.reason || (opts.check ? 'preflight_passed' : 'completed');
    await locked(() => {
      if (result.reason && result.reason !== 'prompt_too_large' && !(result.reason === 'timeout' && result.reclaimed)) {
        const h = health(c);
        h[node] = { failed_at: new Date().toISOString(), until: Date.now() + c.cooldown_ms, reason: result.reason };
        atomic(path.join(state, 'node-health.json'), h);
      }
      if (result.quarantine) atomic(lease.file, { ...lease.data, quarantined: true });
      else release(lease);
    });
    // Never fall back to another node after one may have modified the main checkout.
    if (result.reason === 'main_repo_modified') return receipt('failed', node, i > 0, 'main_repo_modified');
    if (g) {
      step.attempts = g.attempts;
      // Fail closed: a reply that is still not a wire line after the one retry is never passed on.
      if (!g.ok && g.kind === 'wire') { step.reason = 'wire_gate'; return receipt('failed', node, i > 0, 'wire_gate', g.block); }
      if (g.ok) {
        side.note = g.wire.note || null;
        side.warnings.push(...g.wire.warnings);
        if (g.wire.status !== 'OK') { step.reason = 'step_' + g.wire.status.toLowerCase(); return receipt('failed', node, i > 0, step.reason, g.wire.line); }
        result = { ...result, output: g.wire.line };
      }
    }
    if (!result.reason && !opts.check && t.deliver_patch) {
      const artifact = verifyPatch(result.output, t.allowed_paths);
      step.patch = { valid: artifact.valid, reason: artifact.reason ?? null, files: artifact.files?.length ?? 0 };
      return artifact.valid
        ? receipt('completed', node, i > 0, 'completed', result.output, [artifact])
        : receipt('patch_rejected', node, i > 0, artifact.reason, result.output, [artifact]);
    }
    if (!result.reason) return receipt(opts.check ? 'checked' : 'completed', node, i > 0, opts.check ? 'preflight_passed' : 'completed', result.output);
  }
  return receipt('unavailable', null, decisions.length > 1, 'chain_exhausted');
}

// Relay pipeline (--chain / task.pipeline). Built-in external nodes only: codex is a
// controller handoff and would hand control back to the upstream LLM mid-chain.
const PIPELINE_NODES = ['claude', 'agy'];
const MAX_PIPELINE = 8;

function parsePipeline(cliValue, taskValue) {
  const fromCli = cliValue === undefined ? undefined : String(cliValue).split(',').map(s => s.trim());
  check(taskValue === undefined || Array.isArray(taskValue), 'invalid_pipeline');
  if (fromCli !== undefined && taskValue !== undefined) {
    check(JSON.stringify(fromCli) === JSON.stringify(taskValue), 'invalid_pipeline');
  }
  const list = fromCli ?? taskValue;
  if (list === undefined) return null;
  const hop = n => { try { return PIPELINE_NODES.includes(resolveToken(n, aliasTable).driver); } catch { return false; } };
  check(list.length >= 2 && list.length <= MAX_PIPELINE && list.every(hop), 'invalid_pipeline');
  return list;
}

function writeRelayArtifact(taskId, n, line) {
  return writeArtifactFile(`${taskId}_step${n}.md`, line + '\n');
}

async function runChain(t, c, opts, decisions, pipeline) {
  check(!opts.check && !t.require_write && !t.deliver_patch, 'invalid_pipeline');
  const aborted = (node, n, reason, output, artifacts, failed) =>
    ({ ...receipt('chain_aborted', node, false, reason, output, artifacts), failed_step: { step: n, node, ...failed } });
  // Authorize every hop before the first one runs, so a refused hop never leaves a half-run chain.
  const specs = pipeline.map(token => resolveToken(token, aliasTable));
  const side = opts.$side ?? { note: null, warnings: [] };
  for (const [idx, { driver: node }] of specs.entries()) {
    if (!opts['allow-' + node]) return aborted(node, idx + 1, 'recipient_not_authorized', null, [], { status: null, wire: null });
    if (node === 'claude' && !opts['credits-off-confirmed']) return aborted(node, idx + 1, 'billing_unconfirmed', null, [], { status: null, wire: null });
  }
  if (opts['dry-run']) {
    decisions.push(...specs.map((spec, idx) => ({ node: spec.driver, step: idx + 1, reason: 'simulated' })));
    return receipt('dry_run', specs[0].driver, false, 'simulated', null, [{ type: 'relay_plan', pipeline }]);
  }
  if (c.orchestrator_rate_limit.enabled) {
    const rate = await locked(() => consumeHourlyRateLimit(c.orchestrator_rate_limit));
    if (!rate.allowed) return receipt('quota_guard_tripped', null, false, 'orchestrator_rate_limit_exceeded');
  }
  const timeoutMs = Math.min(c.timeout_ms[t.intent], opts['timeout-ms'] ?? Infinity);
  const artifacts = [];
  const staticCtx = staticContext(t);
  let pointer = null;
  let note = t.director_note ?? null;
  let lastWire = null;
  for (const [idx, spec] of specs.entries()) {
    const node = spec.driver;
    const sel = spec.alias ? { model: spec.model, effort: spec.effort } : null;
    const n = idx + 1;
    const hasArtifact = n > 1;
    const step = { node, step: n };
    decisions.push(step);
    const lease = await locked(() => acquire(node, t, c));
    if (lease.reason) { step.reason = lease.reason; return aborted(node, n, lease.reason, null, artifacts, { status: null, wire: null }); }
    if (lease.reclaimed) step.stale_lease_reclaimed = lease.reclaimed;
    let g;
    try {
      g = await wire.gate(attempt => driver(node, c, buildPrompt(staticCtx, c, {
        pointer, note, order: pointer ?? t.context_payload,
        contract: attempt === 0 ? wire.wireContractPrompt(n, hasArtifact, opts.lane) : wire.retryPrompt(n, hasArtifact, '', opts.lane),
      }), false, timeoutMs, null, sel), n, { lane: opts.lane });
    } finally {
      // The lease is always released (or quarantined), including when the driver call throws.
      const result = g?.result ?? { reason: 'driver_failed', quarantine: false };
      await locked(() => {
        if (result.reason && result.reason !== 'prompt_too_large' && !(result.reason === 'timeout' && result.reclaimed)) {
          const h = health(c);
          h[node] = { failed_at: new Date().toISOString(), until: Date.now() + c.cooldown_ms, reason: result.reason };
          atomic(path.join(state, 'node-health.json'), h);
        }
        if (result.quarantine) atomic(lease.file, { ...lease.data, quarantined: true });
        else release(lease);
      });
    }
    step.exit_code = g.result.code;
    step.attempts = g.attempts;
    if (g.result.reclaimed) step.tree_terminated = true;
    if (!g.ok) {
      if (g.kind === 'driver') {
        step.reason = g.result.reason;
        return aborted(node, n, g.result.reason, null, artifacts, { status: null, wire: null });
      }
      step.reason = 'wire_gate';
      return aborted(node, n, 'wire_gate', g.result.output, artifacts, { status: wire.INVALID_WIRE_FORMAT, wire: g.block });
    }
    lastWire = g.wire;
    if (g.wire.warnings.length) { step.warnings = g.wire.warnings; side.warnings.push(...g.wire.warnings); }
    if (g.wire.status !== 'OK') {
      step.reason = 'step_' + g.wire.status.toLowerCase();
      return aborted(node, n, step.reason, g.wire.line, artifacts, { status: g.wire.status, wire: g.wire.line });
    }
    step.reason = 'completed';
    const file = writeRelayArtifact(t.task_id, n, g.wire.line);
    artifacts.push({ type: 'relay', step: n, node, path: file, wire: g.wire.line });
    pointer = file;
    note = g.wire.note || null;
    side.note = note;
  }
  return receipt('completed', pipeline.at(-1), false, 'completed', lastWire.line, artifacts);
}

async function finish(token) {
  check(tokenPattern.test(token), 'invalid_lease_token');
  return locked(() => {
    // finish runs without routing.json, so scan lease files instead of trusting a cap.
    for (let i = 0; i < CAP_BOUNDS.codex[1]; i++) {
      const file = path.join(state, 'leases', 'codex-' + i + '.json');
      if (!fs.existsSync(file)) continue;
      const data = read(file);
      if (token !== data.token) continue;
      const artifacts = data.tree ? [diff(data.tree, data.allowed_paths)] : [];
      const outside = artifacts[0]?.outside_scope.length;
      release({ file, data });
      return receipt(outside ? 'review_required' : 'released', 'codex', false, outside ? 'outside_scope' : 'lease_released', null, artifacts);
    }
    fail('unknown_lease');
  });
}

async function stdin() {
  const parts = [];
  let size = 0;
  for await (const part of process.stdin) {
    size += part.length;
    check(size <= 1024 * 1024, 'request_too_large');
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8').replace(/^\uFEFF/, '')); }
  catch { fail('invalid_json'); }
}

async function main() {
  const start = Date.now(), decisions = [];
  let task_id = null, intent = null, subagent_guard = null, result, lane = null, o = {};
  const side = { note: null, warnings: [] };
  try {
    ({ values: o } = parseArgs({
      options: {
        'allow-claude': { type: 'boolean' },
        'credits-off-confirmed': { type: 'boolean' },
        'allow-agy': { type: 'boolean' },
        'allow-custom': { type: 'boolean' },
        'allow-node': { type: 'string', multiple: true },
        chain: { type: 'string' },
        'json-stdin': { type: 'boolean' },
        'timeout-ms': { type: 'string' },
        check: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        finish: { type: 'string' },
        node: { type: 'string' },
        lane: { type: 'string' },
        'raw-output': { type: 'boolean' },
      },
    }));
    check(!(o['json-stdin'] && o.finish !== undefined), 'invalid_flags');
    check(o.node === undefined || o.finish === undefined, 'invalid_flags');
    if (o['timeout-ms'] !== undefined) {
      o['timeout-ms'] = Number(o['timeout-ms']);
      check(Number.isSafeInteger(o['timeout-ms']) && o['timeout-ms'] > 0, 'invalid_timeout');
    }
    if (o.finish !== undefined) result = await finish(o.finish);
    else {
      const c = config();
      aliasTable = loadAliases();
      subagent_guard = subagentGuardLabel(c.subagent_policy);
      const t = await stdin();
      validate(t, c);
      check(o.lane === undefined || (lanePattern.test(o.lane) && (t.lane === undefined || t.lane === o.lane)), 'invalid_lane');
      lane = o.lane ?? t.lane ?? null;
      o.lane = lane;
      task_id = t.task_id; intent = t.intent;
      const pipeline = parsePipeline(o.chain, t?.pipeline);
      // A relay needs every hop's status, so it cannot run raw; --node picks a single node.
      check(!(pipeline && (o.node !== undefined || o['raw-output'])), 'invalid_flags');
      if (o.node !== undefined) o.$spec = resolveToken(o.node, aliasTable, n => isKnownNode(n, c));
      o.$side = side;
      result = pipeline ? await runChain(t, c, o, decisions, pipeline) : await route(t, c, o, decisions);
    }
  } catch (e) {
    const reason = /^[a-z_]+$/.test(e.message) ? e.message : 'dispatch_error';
    result = receipt('failed', null, decisions.length > 1, reason);
  }
  const code = ['checked', 'completed', 'dry_run', 'handoff_required', 'released'].includes(result.status) ? 0 : 1;
  const executed = task_id !== null && !o['dry-run'] && !o.check && o.finish === undefined;
  if (side.warnings.length) result.warnings = side.warnings;
  if (executed && result.status === 'completed' && typeof result.output === 'string') {
    try { result.artifact_ptr = claimCheck(task_id, result.output, lane, side.note); }
    catch { result.artifact_error = 'artifact_write_failed'; }
  }
  const timestamp = new Date().toISOString();
  if (executed) {
    try {
      appendLedger({
        timestamp, task_id, node: result.node_used, lane, status: result.status,
        artifact_ptr: result.artifact_ptr ?? null, duration_ms: Date.now() - start,
      });
    } catch { result.ledger_error = 'ledger_write_failed'; }
  }
  const row = {
    timestamp, task_id, intent, decisions, fallback_triggered: result.fallback_triggered,
    duration_ms: Date.now() - start, exit_code: code, status: result.status, exit_reason: result.exit_reason,
    ...(subagent_guard ? { subagent_guard } : {}),
  };
  try {
    await locked(() => {
      const folder = path.join(state, 'traces');
      fs.mkdirSync(folder, { recursive: true });
      fs.appendFileSync(path.join(folder, timestamp.slice(0, 10) + '.jsonl'), JSON.stringify(row) + '\n');
    });
    process.exitCode = code;
  } catch {
    result.trace_error = 'trace_write_failed';
    process.exitCode = 1;
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (require.main === module) main();
module.exports = { allocateTree, diff };
