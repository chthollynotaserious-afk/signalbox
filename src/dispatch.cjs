#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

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
const routingFile = expandHome(process.env.SIGNALBOX_ROUTING_CONFIG || path.resolve(__dirname, '..', 'config', 'routing.json'));

const sleep = ms => new Promise(done => setTimeout(done, ms));
const tokenPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

function fail(reason) { throw new Error(reason); }
function check(ok, reason) { if (!ok) fail(reason); }
function read(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function atomic(file, data) {
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(data, null, 2), { flag: 'wx' });
  fs.renameSync(temp, file);
}

async function locked(fn) {
  fs.mkdirSync(state, { recursive: true });
  const lock = path.join(state, '.state-lock');
  const until = Date.now() + 5000;
  for (;;) {
    try { fs.mkdirSync(lock); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      check(Date.now() < until, 'state_lock_busy');
      await sleep(20);
    }
  }
  try { return fn(); } finally { fs.rmdirSync(lock); }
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
  return policy.mode === 'unbounded' ? 'bypassed' : 'capped:' + policy.max_per_session;
}

function applySubagentPolicy(payload, policy) {
  if (policy.mode === 'unbounded') return payload;
  const rule = policy.max_per_session === 0
    ? 'Do not spawn internal subagents during this session.'
    : `Spawn at most ${policy.max_per_session} internal ${policy.max_per_session === 1 ? 'subagent' : 'subagents'} during this session.`;
  return `[signalbox subagent_policy: mode=capped, max_per_session=${policy.max_per_session} — ${rule}]\n\n${payload}`;
}

function config() {
  check(fs.existsSync(routingFile), 'missing_routing_config');
  const c = read(routingFile);
  for (const [n, v] of Object.entries(caps)) check(c.limits[n] === v, 'unsafe_limits');
  c.subagent_policy = validateSubagentPolicy(c.subagent_policy);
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
  check(
    c.nodes.claude.model === 'sonnet' &&
    c.nodes.claude.effort === 'medium' &&
    c.nodes.agy.model === 'gemini-4-hydrogen-low' &&
    c.nodes.agy.effort === 'low' &&
    c.nodes.agy.useG1Credits === false,
    'unsafe_driver_settings'
  );
  for (const chain of Object.values(c.intents)) {
    check(
      Array.isArray(chain) &&
      chain.at(-1) === 'codex' &&
      chain.every(n => Object.hasOwn(caps, n)) &&
      new Set(chain).size === chain.length,
      'invalid_chain'
    );
  }
  return c;
}

function validate(t, c) {
  check(t && typeof t === 'object' && typeof t.task_id === 'string' && idPattern.test(t.task_id), 'invalid_task_id');
  check(typeof t.intent === 'string' && Object.hasOwn(c.intents, t.intent), 'invalid_intent');
  check(typeof t.context_payload === 'string' && t.context_payload.trim() && Buffer.byteLength(t.context_payload) <= 512 * 1024, 'invalid_context');
  check(typeof t.require_write === 'boolean' && Array.isArray(t.allowed_paths) && t.allowed_paths.length <= 128, 'invalid_scope');
  for (const p of t.allowed_paths) {
    check(
      typeof p === 'string' && p.length < 260 && p.split('/').every(part =>
        part && !/[<>:"\\|?*\x00-\x1f]/.test(part) && !/[ .]$/.test(part) &&
        !/^\.git(?:$|~)/i.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)
      ),
      'invalid_path'
    );
  }
  check(!t.require_write || t.allowed_paths.length > 0, 'empty_write_scope');
}

function health() {
  const file = path.join(state, 'node-health.json');
  if (!fs.existsSync(file)) atomic(file, {});
  const h = read(file);
  check(h && typeof h === 'object' && !Array.isArray(h), 'invalid_health');
  for (const [n, v] of Object.entries(h)) {
    check(Object.hasOwn(caps, n) && Number.isSafeInteger(v?.until) && typeof v.reason === 'string', 'invalid_health');
  }
  return h;
}

function acquire(node, t) {
  const h = health();
  if (h[node]?.until > Date.now()) return { reason: 'cooldown' };
  const dir = path.join(state, 'leases');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < caps[node]; i++) {
    const file = path.join(dir, node + '-' + i + '.json');
    if (fs.existsSync(file)) continue;
    const data = { node, token: randomUUID(), task_id: t.task_id, pid: process.pid, started: new Date().toISOString() };
    atomic(file, data);
    return { file, data };
  }
  return { reason: 'busy' };
}

function release(lease) {
  check(read(lease.file).token === lease.data.token, 'lease_owner_mismatch');
  fs.unlinkSync(lease.file);
}

function git(cwd, args) {
  const nullHooks = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const r = spawnSync('git', ['-c', `core.hooksPath=${nullHooks}`, '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  check(r.status === 0, 'git_operation_failed');
  return r.stdout.trimEnd();
}

function allocateTree(root = treeRoot) {
  const repo = git(process.cwd(), ['rev-parse', '--show-toplevel']);
  const base = git(repo, ['rev-parse', '--verify', 'HEAD']);
  const dir = path.join(root, 'dispatch-' + randomUUID(), path.basename(repo));
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(repo, ['worktree', 'add', '--detach', dir, base]);
  return { worktree: dir, base };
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

function driver(node, c, input, probe, timeout) {
  const isClaude = node === 'claude';
  const file = path.join('drivers', isClaude ? 'claude-cli.cjs' : 'agy-cli.cjs');
  const { model, effort } = c.nodes[node];
  const args = [path.join(__dirname, file), '--model', model, '--effort', effort];
  args.push('--dispatch-timeout-ms', String(timeout));
  const override = c.nodes.agy.manual_quota_override_until;
  if (!isClaude && Date.parse(override) > Date.now()) args.push('--manual-quota-override-until', override);
  if (probe) args.push('--check');
  else if (isClaude) args.push('--credits-off-confirmed');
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
    child.on('error', () => { clearTimeout(timer); resolve({ reason: 'spawn_failed', code: null }); });
    child.on('close', async code => {
      clearTimeout(timer);
      if (stopped) {
        let gone = false;
        const target = process.platform === 'win32' ? child.pid : -child.pid;
        const deadline = Date.now() + 500;
        for (;;) {
          try { process.kill(target, 0); }
          catch (e) { gone = e.code === 'ESRCH'; break; }
          if (Date.now() >= deadline) break;
          await sleep(10);
        }
        const reclaimed = treeKilled && gone;
        return resolve({ code, reason: stopped, quarantine: !reclaimed, reclaimed });
      }
      let r; try { r = JSON.parse(stdout); } catch {}
      if (probe && code === 0 && r?.model === model && r.effort === effort && typeof r.cliVersion === 'string') {
        const passed = isClaude
          ? r.loggedIn === true && r.authMethod === 'claude.ai' && r.apiProvider === 'firstParty' && r.subscriptionType === 'pro'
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
      const diagnostic = [stderr, r?.status, r?.stdoutJson?.result, r?.spawnError?.code].join(' ');
      const reason = /quota|rate.limit|429|resource exhausted/i.test(diagnostic)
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

async function route(t, c, opts, decisions) {
  const conserve = c.budget_mode === 'conserve_codex' && ['code_implement', 'deep_analysis'].includes(t.intent);
  if (conserve && t.require_write) return receipt('split_required', null, false, 'delegate_readonly_patch_first');
  const chain = [...c.intents[t.intent]];
  if (conserve && !chain.includes('agy')) chain.splice(-1, 0, 'agy');
  for (const [i, node] of chain.entries()) {
    const step = { node };
    decisions.push(step);
    if (node === 'codex' && conserve && !opts.check) { step.reason = 'codex_budget_reserved'; continue; }
    if (node !== 'codex') {
      if (t.require_write) { step.reason = 'local_write_only'; continue; }
      if (!opts['allow-' + node]) { step.reason = 'recipient_not_authorized'; continue; }
      if (!opts.check && node === 'claude' && !opts['credits-off-confirmed']) { step.reason = 'billing_unconfirmed'; continue; }
    }
    if (opts['dry-run']) {
      step.reason = 'simulated';
      return receipt('dry_run', node, i > 0, step.reason);
    }
    if (opts.check && node === 'codex') {
      step.reason = 'local_controller_available';
      return receipt('checked', node, i > 0, step.reason);
    }
    const lease = await locked(() => acquire(node, t));
    if (lease.reason) { step.reason = lease.reason; continue; }
    if (node === 'codex') {
      let tree;
      try {
        if (t.require_write) tree = allocateTree();
        const artifacts = tree ? [diff(tree, t.allowed_paths)] : [];
        await locked(() => atomic(lease.file, { ...lease.data, tree, allowed_paths: t.allowed_paths }));
        step.reason = 'controller_handoff';
        return receipt('handoff_required', node, i > 0, step.reason, { lease_token: lease.data.token }, artifacts);
      } catch (e) {
        await locked(() => release(lease));
        step.reason = 'handoff_failed';
        return receipt('failed', node, i > 0, step.reason, null, tree ? [tree] : []);
      }
    }
    const payload = opts.check ? '' : applySubagentPolicy(t.context_payload, c.subagent_policy);
    const result = await driver(node, c, payload, opts.check, Math.min(c.timeout_ms[t.intent], opts['timeout-ms'] ?? Infinity));
    step.exit_code = result.code;
    if (result.override) step.manual_quota_override_until = result.override;
    if (result.reclaimed) step.tree_terminated = true;
    step.reason = result.reason || (opts.check ? 'preflight_passed' : 'completed');
    await locked(() => {
      if (result.reason && !(result.reason === 'timeout' && result.reclaimed)) {
        const h = health();
        h[node] = { failed_at: new Date().toISOString(), until: Date.now() + c.cooldown_ms, reason: result.reason };
        atomic(path.join(state, 'node-health.json'), h);
      }
      if (!result.quarantine) release(lease);
    });
    if (!result.reason) return receipt(opts.check ? 'checked' : 'completed', node, i > 0, opts.check ? 'preflight_passed' : 'completed', result.output);
  }
  return receipt('unavailable', null, decisions.length > 1, 'chain_exhausted');
}

async function finish(token) {
  check(tokenPattern.test(token), 'invalid_lease_token');
  return locked(() => {
    for (let i = 0; i < caps.codex; i++) {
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
  let task_id = null, intent = null, subagent_guard = null, result;
  try {
    const { values: o } = parseArgs({
      options: {
        'allow-claude': { type: 'boolean' },
        'credits-off-confirmed': { type: 'boolean' },
        'allow-agy': { type: 'boolean' },
        'timeout-ms': { type: 'string' },
        check: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        finish: { type: 'string' },
      },
    });
    if (o['timeout-ms'] !== undefined) {
      o['timeout-ms'] = Number(o['timeout-ms']);
      check(Number.isSafeInteger(o['timeout-ms']) && o['timeout-ms'] > 0, 'invalid_timeout');
    }
    if (o.finish !== undefined) result = await finish(o.finish);
    else {
      const c = config();
      subagent_guard = subagentGuardLabel(c.subagent_policy);
      const t = await stdin();
      validate(t, c);
      task_id = t.task_id; intent = t.intent;
      result = await route(t, c, o, decisions);
    }
  } catch (e) {
    const reason = /^[a-z_]+$/.test(e.message) ? e.message : 'dispatch_error';
    result = receipt('failed', null, decisions.length > 1, reason);
  }
  const code = ['checked', 'completed', 'dry_run', 'handoff_required', 'released'].includes(result.status) ? 0 : 1;
  const timestamp = new Date().toISOString();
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
