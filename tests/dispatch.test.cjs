'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const claudeDriverPath = path.join(repoRoot, 'src', 'drivers', 'claude-cli.cjs');
const agyDriverPath = path.join(repoRoot, 'src', 'drivers', 'agy-cli.cjs');

test('Claude CLI entry rejects inference before spawning without billing confirmation', () => {
  const run = spawnSync(process.execPath, [claudeDriverPath], { input: 'isolated contract test', encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Confirm Usage credits and auto-reload/);
  assert.equal(run.stdout, '');
});

test('AGY session config disables credit fallback for quota and inference', () => {
  const src = fs.readFileSync(agyDriverPath, 'utf8');
  assert.match(src, /useG1Credits:\s*false/);
  assert.match(src, /'--settings',\s*config,\s*'-p',\s*'\/usage'/);
  assert.match(src, /const selection = \['--settings',\s*config/);
  assert.match(src, /'inference',\s*\[\s*\.\.\.selection/);
});

const request = {
  task_id: 'contract-test',
  intent: 'code_review',
  allowed_paths: ['sample.txt'],
  context_payload: 'AUTHORIZED_FIXTURE_TEXT',
  require_write: false,
};

function invoke(dir, args, body, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(dir, 'src', 'dispatch.cjs'), ...args], {
      cwd: dir, windowsHide: true, ...options,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', part => { stdout += part; });
    child.stderr.on('data', part => { stderr += part; });
    child.on('error', reject);
    child.on('close', code => {
      try { resolve({ code, receipt: JSON.parse(stdout), stderr }); }
      catch (err) { reject(new Error('Invalid dispatch stdout: ' + stdout + ' ' + stderr)); }
    });
    child.stdin.end(JSON.stringify(body));
  });
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(__dirname, '.test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src', 'drivers'), { recursive: true });
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'src', 'dispatch.cjs'), path.join(root, 'src', 'dispatch.cjs'));
  fs.copyFileSync(path.join(repoRoot, 'src', 'patch.cjs'), path.join(root, 'src', 'patch.cjs'));
  fs.copyFileSync(path.join(repoRoot, 'src', 'wire.cjs'), path.join(root, 'src', 'wire.cjs'));
  fs.copyFileSync(path.join(repoRoot, 'config', 'routing.example.json'), path.join(root, 'config', 'routing.json'));
  return root;
}

function fakeDriver(dir, node, implementation) {
  const file = node === 'claude' ? 'claude-cli.cjs' : 'agy-cli.cjs';
  fs.writeFileSync(
    path.join(dir, 'src', 'drivers', file),
    "const fs = require('node:fs');\n" +
    "const path = require('node:path');\n" +
    "fs.appendFileSync(path.join(__dirname, '..', '..', 'called-" + node + "'), '1');\n" +
    implementation
  );
}

const claudeOK = `
const input = fs.readFileSync(0, 'utf8');
const args = process.argv.slice(2);
if (!args.includes('--credits-off-confirmed') || !args.includes('sonnet') || !args.includes('medium') ||
    !input.includes('AUTHORIZED_FIXTURE_TEXT')) process.exit(31);
console.log(JSON.stringify({ exitCode: 0, stdoutJson: { type: 'result', subtype: 'success', is_error: false, result: 'CLAUDE_FIXTURE_OK' } }));`;

const agyOK = `
console.log(JSON.stringify({ exitCode: 0, status: 'SUCCESS', response: 'AGY_FIXTURE_OK' }));`;

function checkReceipt(receipt) {
  for (const field of ['status', 'node_used', 'fallback_triggered', 'exit_reason', 'output', 'artifacts']) {
    assert.ok(Object.hasOwn(receipt, field), 'missing receipt field ' + field);
  }
}

function findFiles(root, basename) {
  const matches = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const child = path.join(root, entry.name);
    if (entry.isDirectory()) matches.push(...findFiles(child, basename));
    else if (basename.test(entry.name)) matches.push(child);
  }
  return matches;
}

async function waitForMarker(name) {
  const end = Date.now() + 5000;
  while (!fs.existsSync(name) && Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(fs.existsSync(name), true, 'mock driver did not start');
}

const flags = ['--allow-claude', '--credits-off-confirmed', '--allow-agy'];

function run(root, args, body = request, extraEnv = {}) {
  return invoke(root, args, body, {
    env: {
      ...process.env,
      SIGNALBOX_STATE_DIR: path.join(root, 'state'),
      SIGNALBOX_WORKTREE_ROOT: path.join(root, 'trees'),
      SIGNALBOX_ROUTING_CONFIG: path.join(root, 'config', 'routing.json'),
      SIGNALBOX_LOCAL_CONFIG: path.join(root, 'config', 'local.json'),
      SIGNALBOX_AGY_SETTINGS_DIR: path.join(root, 'empty-settings'),
      ...extraEnv,
    },
  });
}

test('normal review validates CLI arguments, receipt and single-line private trace', async t => {
  const root = fixture(t);
  fakeDriver(root, 'claude', claudeOK);
  const { receipt: r, code } = await run(root, flags);
  checkReceipt(r);
  assert.equal(code, 0);
  assert.equal(r.output, 'CLAUDE_FIXTURE_OK');
  assert.equal(r.fallback_triggered, false);
  const lines = fs.readFileSync(findFiles(root, /\.jsonl$/)[0], 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]);
  assert.equal(row.task_id, request.task_id);
  assert.deepEqual(row.decisions, [{ node: 'claude', exit_code: 0, reason: 'completed' }]);
  assert.doesNotMatch(lines[0], /AUTHORIZED_FIXTURE|CLAUDE_FIXTURE/);
});

test('driver rejection opens persistent circuit, another process skips Claude', async t => {
  const root = fixture(t);
  fakeDriver(root, 'claude', "console.log(JSON.stringify({status:'QUOTA_EXHAUSTED'}));process.exitCode=1;");
  fakeDriver(root, 'agy', agyOK);
  for (let i = 0; i < 2; i++) {
    const { receipt: r } = await run(root, flags);
    assert.equal(r.node_used, 'agy');
    assert.equal(r.fallback_triggered, true);
    assert.equal(r.output, 'AGY_FIXTURE_OK');
  }
  assert.equal(fs.readFileSync(path.join(root, 'called-claude'), 'utf8'), '1');
  const healthFile = findFiles(root, /^node-health\.json$/)[0];
  const h = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
  assert.ok(h.claude.until > Date.now());
  assert.equal(h.claude.reason, 'rate_limited');
  const lines = fs.readFileSync(findFiles(root, /\.jsonl$/)[0], 'utf8').trim().split('\n');
  assert.equal(JSON.parse(lines[1]).decisions[0].reason, 'cooldown');
  h.claude.until = 0;
  fs.writeFileSync(healthFile, JSON.stringify(h));
  await run(root, flags);
  assert.equal(fs.readFileSync(path.join(root, 'called-claude'), 'utf8'), '11');
});

test('live cross-process slots enforce a single external worker and two handoffs', async t => {
  const root = fixture(t);
  fakeDriver(root, 'claude', claudeOK.replace('console.log(', 'setTimeout(()=>console.log(').replace('}));', '})),1200);'));
  fakeDriver(root, 'agy', agyOK.replace('console.log(', 'setTimeout(()=>console.log(').replace('}));', '})),1000);'));
  const c = run(root, flags);
  await waitForMarker(path.join(root, 'called-claude'));
  const a = run(root, flags);
  await waitForMarker(path.join(root, 'called-agy'));
  const others = await Promise.all([run(root, flags), run(root, flags), run(root, flags)]);
  assert.equal(others.filter(x => x.receipt.status === 'handoff_required').length, 2);
  assert.equal(others.filter(x => x.receipt.status === 'unavailable').length, 1);
  for (const x of others.filter(x => x.receipt.output)) {
    assert.equal((await run(root, ['--finish', x.receipt.output.lease_token])).receipt.status, 'released');
  }
  assert.equal((await c).receipt.output, 'CLAUDE_FIXTURE_OK');
  assert.equal((await a).receipt.output, 'AGY_FIXTURE_OK');
});

test('authorization, dry-run and malformed input never launch external drivers', async t => {
  const root = fixture(t);
  fakeDriver(root, 'claude', claudeOK);
  fakeDriver(root, 'agy', agyOK);
  assert.equal((await run(root, [...flags, '--dry-run'])).receipt.status, 'dry_run');
  assert.equal((await run(root, ['--allow-claude'])).receipt.node_used, 'codex');
  for (const bad of [{ allowed_paths: ['../bad'] }, { require_write: 'false' }, { intent: 'constructor' }]) {
    assert.equal((await run(root, flags, { ...request, ...bad })).code, 1);
  }
  assert.deepEqual(findFiles(root, /^called-/), []);
});

test('distinct detached worktree reports tracked, untracked and out-of-scope changes', t => {
  const root = fixture(t);
  const git = args => assert.equal(spawnSync('git', args, { cwd: root }).status, 0);
  git(['init', '-q']);
  fs.writeFileSync(path.join(root, 'sample.txt'), 'base\n');
  git(['add', 'sample.txt']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base']);
  const original = process.cwd();
  let tree;
  const { allocateTree, diff } = require(path.join(repoRoot, 'src', 'dispatch.cjs'));
  try {
    process.chdir(root);
    tree = allocateTree(path.join(root, 'temp-trees'));
  } finally {
    process.chdir(original);
  }
  fs.writeFileSync(path.join(tree.worktree, 'sample.txt'), 'changed\n');
  fs.writeFileSync(path.join(tree.worktree, 'unexpected.txt'), 'extra\n');
  const summary = diff(tree, ['sample.txt']);
  assert.match(summary.stat, /sample\.txt/);
  assert.deepEqual(summary.untracked, ['unexpected.txt']);
  assert.deepEqual(summary.outside_scope, ['unexpected.txt']);
  assert.equal(fs.readFileSync(path.join(root, 'sample.txt'), 'utf8'), 'base\n');
});

// A killed process is gone once kill(pid, 0) reports ESRCH, or on Linux once it is only a
// zombie: containers whose PID 1 never reaps orphans leave killed descendants as <defunct>.
function processGone(pid) {
  try { process.kill(pid, 0); } catch (e) { return e.code === 'ESRCH'; }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
  } catch { return false; }
}

test('timeout kills driver and descendant before the next request reuses the slot', async t => {
  const root = fixture(t);
  const file = path.join(root, 'config', 'routing.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  c.timeout_ms.code_review = 900;
  fs.writeFileSync(file, JSON.stringify(c));
  fakeDriver(
    root,
    'claude',
    `const nested = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{},10000)']);
    fs.writeFileSync(path.join(__dirname, '..', '..', 'pids'), JSON.stringify([process.pid, nested.pid]));`
  );
  fakeDriver(root, 'agy', agyOK);
  const first = await run(root, flags);
  assert.equal(first.receipt.output, 'AGY_FIXTURE_OK');
  for (const pid of JSON.parse(fs.readFileSync(path.join(root, 'pids'), 'utf8'))) {
    assert.equal(processGone(pid), true, `pid ${pid} still running`);
  }
  assert.deepEqual(findFiles(root, /^claude-0\.json$/), []);
  fakeDriver(root, 'claude', claudeOK);
  assert.equal((await run(root, flags)).receipt.output, 'CLAUDE_FIXTURE_OK');
});

test('malformed health, repeated route and higher concurrency fail closed', async t => {
  const root = fixture(t);
  const file = path.join(root, 'config', 'routing.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  fakeDriver(root, 'claude', claudeOK);
  for (const changes of [{ limits: { ...c.limits, claude: 3 } }, { intents: { code_review: ['claude', 'claude', 'codex'] } }]) {
    fs.writeFileSync(file, JSON.stringify({ ...c, ...changes }));
    assert.equal((await run(root, flags)).code, 1);
  }
  fs.writeFileSync(file, JSON.stringify(c));
  fs.writeFileSync(path.join(root, 'state', 'node-health.json'), '{');
  assert.equal((await run(root, flags)).code, 1);
  assert.deepEqual(findFiles(root, /^called-/), []);
});

test('write handoff and finish report the actual diff and scope violation', async t => {
  const root = fixture(t);
  const parent = path.join(root, 'trees');
  const git = args => assert.equal(spawnSync('git', args, { cwd: root }).status, 0);
  git(['init', '-q']);
  fs.writeFileSync(path.join(root, 'sample.txt'), 'original');
  git(['add', 'sample.txt']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base']);
  const { receipt: r } = await run(root, flags, { ...request, require_write: true });
  assert.equal(r.status, 'handoff_required');
  const dir = r.artifacts[0].worktree;
  assert.equal(path.relative(parent, dir).startsWith('..'), false);
  fs.writeFileSync(path.join(dir, 'sample.txt'), 'modified');
  fs.writeFileSync(path.join(dir, 'extra.txt'), 'extra');
  const finished = await run(root, ['--finish', r.output.lease_token]);
  assert.equal(finished.code, 1);
  assert.equal(finished.receipt.status, 'review_required');
  assert.deepEqual(finished.receipt.artifacts[0].outside_scope, ['extra.txt']);
  assert.equal(fs.readFileSync(path.join(root, 'sample.txt'), 'utf8'), 'original');
  assert.equal((await run(root, ['--finish', r.output.lease_token])).code, 1);
});

test('intent deadlines and conserve routing', async t => {
  const root = fixture(t);
  const file = path.join(root, 'config', 'routing.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(c.timeout_ms, { code_review: 240000, quick_check: 240000, deep_analysis: 360000, code_implement: 360000 });
  c.budget_mode = 'conserve_codex';
  c.timeout_ms.code_review = 360001;
  fs.writeFileSync(file, JSON.stringify(c));
  assert.equal((await run(root, flags)).receipt.exit_reason, 'unsafe_timeout');
  c.timeout_ms.code_review = 1500;
  fs.writeFileSync(file, JSON.stringify(c));
  fakeDriver(root, 'claude', claudeOK.replace('console.log(', "fs.writeFileSync(path.join(__dirname,'..','..','timeout'),args[args.indexOf('--dispatch-timeout-ms')+1]); console.log("));
  fakeDriver(root, 'agy', agyOK);
  assert.equal((await run(root, flags)).receipt.output, 'CLAUDE_FIXTURE_OK');
  assert.equal(fs.readFileSync(path.join(root, 'timeout'), 'utf8'), '1500');
  const long = { ...request, intent: 'deep_analysis' };
  assert.equal((await run(root, flags, long)).receipt.output, 'CLAUDE_FIXTURE_OK');
  assert.equal(fs.readFileSync(path.join(root, 'timeout'), 'utf8'), '360000');
  assert.equal((await run(root, ['--allow-agy'], long)).receipt.output, 'AGY_FIXTURE_OK');
  assert.equal((await run(root, [], long)).receipt.status, 'unavailable');
  assert.equal((await run(root, flags, { ...long, require_write: true })).receipt.status, 'split_required');
});

test('AGY manual window applies only to an isolated /usage denial and never enables credits', async t => {
  const source = fs.readFileSync(agyDriverPath, 'utf8');
  for (const [active, error, passes] of [
    [true, 'Access is denied', true],
    [false, 'Access is denied', false],
    [true, 'Access is denied\nquota exceeded', false],
    [true, 'zero', false],
  ]) {
    const root = fixture(t);
    const file = path.join(root, 'config', 'routing.json');
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    c.nodes.agy.manual_quota_override_until = new Date(Date.now() + (active ? 60000 : -60000)).toISOString();
    fs.writeFileSync(file, JSON.stringify(c));
    // Execute the actual driver logic; mock only its lowest-level CLI spawnSync invocation.
    const tmpDir = path.join(root, 'tmp');
    fs.mkdirSync(tmpDir);
    fs.writeFileSync(
      path.join(root, 'src', 'drivers', 'agy-cli.cjs'),
      "require('./mock.cjs');\n" + source
    );
    fs.writeFileSync(
      path.join(root, 'src', 'drivers', 'mock.cjs'),
      'const error = ' + JSON.stringify(error) + ';\n' + String.raw`
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
require('node:child_process').spawnSync = (_exe, args, opts) => {
  const result = text => ({ status: 0, stdout: text, stderr: '' });
  if (args.includes('--version')) return result('1.5.27');
  if (args.includes('models')) return result('gemini-4-hydrogen-low');
  assert.equal(JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8')).useG1Credits, false);
  if (args.includes('/usage')) return error === 'zero'
    ? result(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{ buckets: [{ remaining_fraction: 0 }] }] } } }))
    : { status: 1, stderr: error, stdout: '' };
  if (args.includes('/effort')) return result('{"status":"SUCCESS","response":"low"}');
  assert.ok(args.includes('360s'));
  assert.equal(opts.timeout, 360000);
  fs.writeFileSync(path.join(__dirname, '..', '..', 'inference'), '1');
  return result('{"event":"result","result":{"status":"SUCCESS","response":"OK"}}');
};`
    );
    const { receipt: r } = await run(root, ['--allow-agy'], { ...request, intent: 'code_implement' }, { TMP: tmpDir, TEMP: tmpDir, TMPDIR: tmpDir });
    assert.equal(r.node_used, passes ? 'agy' : 'codex');
    assert.equal(fs.existsSync(path.join(root, 'inference')), passes);
    const row = JSON.parse(fs.readFileSync(findFiles(root, /\.jsonl$/)[0], 'utf8'));
    assert.equal(
      row.decisions.find(d => d.node === 'agy').manual_quota_override_until,
      passes ? c.nodes.agy.manual_quota_override_until : undefined
    );
  }
});

test('subagent_policy enforces capped hints, fail-closed unbounded guard, and bypassed trace marker', async t => {
  const captureClaude = `
const input = fs.readFileSync(0, 'utf8');
fs.writeFileSync(path.join(__dirname, '..', '..', 'captured-input'), input);
console.log(JSON.stringify({ exitCode: 0, stdoutJson: { type: 'result', subtype: 'success', is_error: false, result: 'CLAUDE_POLICY_OK' } }));`;

  // 1. Default capped mode (max_per_session: 1 from routing.example.json)
  {
    const root = fixture(t);
    fakeDriver(root, 'claude', captureClaude);
    const { code, receipt: r } = await run(root, flags);
    assert.equal(code, 0);
    assert.equal(r.output, 'CLAUDE_POLICY_OK');
    const captured = fs.readFileSync(path.join(root, 'captured-input'), 'utf8');
    assert.match(captured, /mode=capped, max_per_session=1/);
    assert.match(captured, /Spawn at most 1 internal subagent/);
    assert.ok(captured.endsWith('AUTHORIZED_FIXTURE_TEXT'));
    const row = JSON.parse(fs.readFileSync(findFiles(root, /\.jsonl$/)[0], 'utf8').trim());
    assert.equal(row.subagent_guard, 'hint:1');
  }

  // 2. Capped zero-subagent mode (max_per_session: 0)
  {
    const root = fixture(t);
    const file = path.join(root, 'config', 'routing.json');
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    c.subagent_policy = { mode: 'capped', max_per_session: 0, allow_unbounded: false };
    fs.writeFileSync(file, JSON.stringify(c));
    fakeDriver(root, 'claude', captureClaude);
    const { code } = await run(root, flags);
    assert.equal(code, 0);
    const captured = fs.readFileSync(path.join(root, 'captured-input'), 'utf8');
    assert.match(captured, /mode=capped, max_per_session=0/);
    assert.match(captured, /Do not spawn internal subagents/);
    const row = JSON.parse(fs.readFileSync(findFiles(root, /\.jsonl$/)[0], 'utf8').trim());
    assert.equal(row.subagent_guard, 'hint:0');
  }

  // 3. Fail-closed when mode is unbounded without allow_unbounded: true, or invalid mode
  {
    const root = fixture(t);
    const file = path.join(root, 'config', 'routing.json');
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    fakeDriver(root, 'claude', captureClaude);
    for (const [policy, expectedReason] of [
      [{ mode: 'unbounded', max_per_session: 1, allow_unbounded: false }, 'unsafe_subagent_policy'],
      [{ mode: 'unbounded' }, 'unsafe_subagent_policy'],
      [{ mode: 'free', max_per_session: 1, allow_unbounded: false }, 'invalid_subagent_policy'],
      [{ mode: 'capped', max_per_session: -1, allow_unbounded: false }, 'invalid_subagent_policy'],
    ]) {
      fs.writeFileSync(file, JSON.stringify({ ...c, subagent_policy: policy }));
      const res = await run(root, flags);
      assert.equal(res.code, 1);
      assert.equal(res.receipt.status, 'failed');
      assert.equal(res.receipt.exit_reason, expectedReason);
    }
    assert.deepEqual(findFiles(root, /^called-/), []);
  }

  // 4. Explicit unbounded burn mode lifts prompt hint, logs subagent_guard: "bypassed", and keeps hard locks active
  {
    const root = fixture(t);
    const file = path.join(root, 'config', 'routing.json');
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    c.subagent_policy = { mode: 'unbounded', max_per_session: 1, allow_unbounded: true };
    fs.writeFileSync(file, JSON.stringify(c));
    fakeDriver(root, 'claude', captureClaude);
    const { code, receipt: r } = await run(root, flags);
    assert.equal(code, 0);
    assert.equal(r.output, 'CLAUDE_POLICY_OK');
    assert.equal(fs.readFileSync(path.join(root, 'captured-input'), 'utf8'), 'AUTHORIZED_FIXTURE_TEXT');
    const lines = fs.readFileSync(findFiles(root, /\.jsonl$/)[0], 'utf8').trim().split('\n');
    assert.equal(JSON.parse(lines[0]).subagent_guard, 'bypassed');

    // Hard billing lock still blocks claude without --credits-off-confirmed
    const unconfirmed = await run(root, ['--allow-claude']);
    assert.equal(unconfirmed.receipt.node_used, 'codex');
    assert.equal(fs.readFileSync(path.join(root, 'called-claude'), 'utf8'), '1');
    assert.equal((await run(root, ['--finish', unconfirmed.receipt.output.lease_token])).receipt.status, 'released');

    // Top-level concurrency cap still fails closed
    fs.writeFileSync(file, JSON.stringify({ ...c, limits: { ...c.limits, claude: 3 } }));
    const overLimit = await run(root, flags);
    assert.equal(overLimit.code, 1);
    assert.equal(overLimit.receipt.exit_reason, 'unsafe_limits');
  }
});

test('generic-cli enforces _UNVERIFIED_ guard, billing_guard, worktree lock, env stripping, arg/stdin modes, and extract_last_fence', async t => {
  const genericDriver = require(path.join(repoRoot, 'src', 'drivers', 'generic-cli.cjs'));
  const exampleCustom = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config', 'nodes.custom.example.json'), 'utf8'));

  // 1. Direct contract checks on config/nodes.custom.example.json (workbuddy & zcode)
  for (const name of ['workbuddy', 'zcode']) {
    assert.throws(() => genericDriver.validateNodeConfig(exampleCustom.custom_nodes[name]), /_UNVERIFIED_/);
  }
  assert.throws(() => genericDriver.validateNodeConfig({
    driver: 'generic-cli',
    command: process.execPath,
    args_template: ['{{prompt}}'],
    prompt_mode: 'arg',
    billing_guard: { require_confirmed_flag: false, strip_env_keys: [] },
  }), /require_confirmed_flag must be true/);
  assert.throws(() => genericDriver.runGenericNode({
    driver: 'generic-cli',
    command: process.execPath,
    args_template: ['{{prompt}}'],
    prompt_mode: 'arg',
    billing_guard: { require_confirmed_flag: true, strip_env_keys: [] },
  }, {
    prompt: 'hello',
    workdir: repoRoot,
    creditsOffConfirmed: false,
  }), /--credits-off-confirmed/);
  assert.throws(() => genericDriver.assertDetachedWorktree(repoRoot), /detached Git worktree/);

  // 2. End-to-end dispatch via dispatch.cjs using offline mock Node scripts in a temp git repo
  const root = fixture(t);
  fs.copyFileSync(path.join(repoRoot, 'src', 'drivers', 'generic-cli.cjs'), path.join(root, 'src', 'drivers', 'generic-cli.cjs'));
  const git = args => assert.equal(spawnSync('git', args, { cwd: root }).status, 0);
  git(['init', '-q']);
  fs.writeFileSync(path.join(root, 'sample.txt'), 'base\n');
  git(['add', 'sample.txt']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base']);

  const argMock = path.join(root, 'mock-arg.cjs');
  fs.writeFileSync(argMock, `
const fs = require('node:fs');
const path = require('node:path');
const out = {
  cwd: process.cwd(),
  gitFile: fs.statSync(path.join(process.cwd(), '.git')).isFile(),
  argPrompt: process.argv[2] || '',
  keys: [process.env.OPENAI_API_KEY, process.env.ANTHROPIC_API_KEY, process.env.DEEPSEEK_API_KEY],
};
fs.writeFileSync(${JSON.stringify(path.join(root, 'state', 'arg-observed.json'))}, JSON.stringify(out));
console.log('Preamble\\n\`\`\`js\\noldFence();\\n\`\`\`\\nMore chatter\\n\`\`\`diff\\n--- a/sample.txt\\n+++ b/sample.txt\\n\`\`\`\\nTrailing note');
`);

  const stdinMock = path.join(root, 'mock-stdin.cjs');
  fs.writeFileSync(stdinMock, `
const fs = require('node:fs');
const path = require('node:path');
const stdinPrompt = fs.readFileSync(0, 'utf8');
const out = {
  cwd: process.cwd(),
  gitFile: fs.statSync(path.join(process.cwd(), '.git')).isFile(),
  stdinPrompt,
  keys: [process.env.OPENAI_API_KEY, process.env.ANTHROPIC_API_KEY, process.env.DEEPSEEK_API_KEY],
};
fs.writeFileSync(${JSON.stringify(path.join(root, 'state', 'stdin-observed.json'))}, JSON.stringify(out));
console.log('RAW_STDIN_OK');
`);

  const customCfgPath = path.join(root, 'config', 'nodes.custom.json');
  fs.writeFileSync(customCfgPath, JSON.stringify({
    custom_nodes: {
      'custom-arg': {
        driver: 'generic-cli',
        command: process.execPath,
        args_template: [argMock, '{{prompt}}'],
        prompt_mode: 'arg',
        slots: 1,
        billing_guard: {
          require_confirmed_flag: true,
          strip_env_keys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY'],
        },
        extract_last_fence: true,
      },
      'custom-stdin': {
        driver: 'generic-cli',
        command: process.execPath,
        args_template: [stdinMock],
        prompt_mode: 'stdin',
        slots: 1,
        billing_guard: {
          require_confirmed_flag: true,
          strip_env_keys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY'],
        },
        extract_last_fence: false,
      },
      'unverified-node': {
        driver: 'generic-cli',
        command: process.execPath,
        args_template: ['_UNVERIFIED_HEADLESS_FLAG_'],
        prompt_mode: 'stdin',
        slots: 1,
        billing_guard: { require_confirmed_flag: true, strip_env_keys: ['OPENAI_API_KEY'] },
        extract_last_fence: true,
      },
    },
  }));

  const routingPath = path.join(root, 'config', 'routing.json');
  const routing = JSON.parse(fs.readFileSync(routingPath, 'utf8'));
  routing.intents.quick_check = ['custom-arg', 'codex'];
  routing.intents.code_review = ['unverified-node', 'custom-stdin', 'codex'];
  fs.writeFileSync(routingPath, JSON.stringify(routing));

  const extraEnv = {
    SIGNALBOX_CUSTOM_NODES_CONFIG: customCfgPath,
    OPENAI_API_KEY: 'sk-test-openai',
    ANTHROPIC_API_KEY: 'sk-ant-test',
    DEEPSEEK_API_KEY: 'sk-ds-test',
  };

  // Arg mode + extract_last_fence + env stripping + detached worktree lock
  const resArg = await run(root, ['--allow-node', 'custom-arg', '--credits-off-confirmed'], { ...request, intent: 'quick_check' }, extraEnv);
  assert.equal(resArg.code, 0);
  assert.equal(resArg.receipt.node_used, 'custom-arg');
  assert.equal(resArg.receipt.output, '--- a/sample.txt\n+++ b/sample.txt');
  const argObs = JSON.parse(fs.readFileSync(path.join(root, 'state', 'arg-observed.json'), 'utf8'));
  assert.equal(argObs.gitFile, true);
  assert.notEqual(path.resolve(argObs.cwd), path.resolve(root));
  assert.equal(path.relative(path.join(root, 'trees'), argObs.cwd).startsWith('..'), false);
  assert.match(argObs.argPrompt, /AUTHORIZED_FIXTURE_TEXT$/);
  assert.deepEqual(argObs.keys, [null, null, null]);
  assert.equal(fs.existsSync(argObs.cwd), false);

  // Unverified node rejected before spawn + falls back to stdin custom node
  const resStdin = await run(root, ['--allow-custom', '--credits-off-confirmed'], { ...request, intent: 'code_review' }, extraEnv);
  assert.equal(resStdin.code, 0);
  assert.equal(resStdin.receipt.node_used, 'custom-stdin');
  assert.equal(resStdin.receipt.fallback_triggered, true);
  assert.equal(resStdin.receipt.output, 'RAW_STDIN_OK');
  const stdinObs = JSON.parse(fs.readFileSync(path.join(root, 'state', 'stdin-observed.json'), 'utf8'));
  assert.equal(stdinObs.gitFile, true);
  assert.match(stdinObs.stdinPrompt, /AUTHORIZED_FIXTURE_TEXT$/);
  assert.deepEqual(stdinObs.keys, [null, null, null]);
  assert.equal(fs.existsSync(stdinObs.cwd), false);

  const traceRows = fs.readFileSync(findFiles(root, /\.jsonl$/)[0], 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(traceRows[1].decisions[0].reason, 'unverified_node_config');
});

test('shipped example config enables the orchestrator rate limit by default', () => {
  const example = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config', 'routing.example.json'), 'utf8'));
  assert.equal(example.orchestrator_rate_limit.enabled, true);
  assert.equal(example.nodes.claude.unknown_quota, 'allow');
});

test('--json-stdin entry point outputs single-line structured JSON receipt', async t => {
  const root = fixture(t);
  fakeDriver(root, 'claude', claudeOK);
  const child = spawn(process.execPath, [path.join(root, 'src', 'dispatch.cjs'), '--json-stdin', ...flags], {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      SIGNALBOX_STATE_DIR: path.join(root, 'state'),
      SIGNALBOX_WORKTREE_ROOT: path.join(root, 'trees'),
      SIGNALBOX_ROUTING_CONFIG: path.join(root, 'config', 'routing.json'),
      SIGNALBOX_LOCAL_CONFIG: path.join(root, 'config', 'local.json'),
      SIGNALBOX_AGY_SETTINGS_DIR: path.join(root, 'empty-settings'),
    },
  });
  let stdout = '';
  child.stdout.on('data', part => { stdout += part; });
  child.stdin.end(JSON.stringify(request));
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  assert.equal(code, 0);
  const lines = stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  const r = JSON.parse(lines[0]);
  checkReceipt(r);
  assert.equal(r.status, 'completed');
  assert.equal(r.node_used, 'claude');

  const conflict = await run(root, ['--json-stdin', '--finish', '550e8400-e29b-41d4-a716-446655440000']);
  assert.equal(conflict.code, 1);
  assert.equal(conflict.receipt.exit_reason, 'invalid_flags');
});

test('orchestrator_rate_limit returns quota_guard_tripped once hourly cap is reached', async t => {
  const root = fixture(t);
  const file = path.join(root, 'config', 'routing.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  c.orchestrator_rate_limit = { enabled: true, max_dispatches_per_hour: 2 };
  fs.writeFileSync(file, JSON.stringify(c));
  fakeDriver(root, 'claude', claudeOK);

  for (let i = 0; i < 2; i++) {
    const res = await run(root, ['--json-stdin', ...flags]);
    assert.equal(res.code, 0);
    assert.equal(res.receipt.status, 'completed');
  }
  const tripped = await run(root, ['--json-stdin', ...flags]);
  assert.equal(tripped.code, 1);
  assert.equal(tripped.receipt.status, 'quota_guard_tripped');
  assert.equal(tripped.receipt.exit_reason, 'orchestrator_rate_limit_exceeded');
  assert.equal(fs.readFileSync(path.join(root, 'called-claude'), 'utf8'), '11');

  // Dry-run does not trip or consume rate budget
  const dry = await run(root, ['--json-stdin', '--dry-run', ...flags]);
  assert.equal(dry.code, 0);
  assert.equal(dry.receipt.status, 'dry_run');

  // Malformed rate limit fails closed
  fs.writeFileSync(file, JSON.stringify({ ...c, orchestrator_rate_limit: { enabled: true, max_dispatches_per_hour: 0 } }));
  const invalid = await run(root, flags);
  assert.equal(invalid.code, 1);
  assert.equal(invalid.receipt.exit_reason, 'invalid_rate_limit');
});

// ---------------------------------------------------------------------------
// Robustness: env allowlist, stale lock/lease recovery, configurable settings
// ---------------------------------------------------------------------------

function deadPid() {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

function writeLease(root, name, data) {
  const dir = path.join(root, 'state', 'leases');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(data));
}

function traceRows(root) {
  return fs.readFileSync(findFiles(root, /\.jsonl$/)[0], 'utf8').trim().split('\n').map(l => JSON.parse(l));
}

test('generic-cli child env is an allowlist: pass_env_keys opts in, strip_env_keys always wins', () => {
  const { buildChildEnv, validateNodeConfig } = require(path.join(repoRoot, 'src', 'drivers', 'generic-cli.cjs'));
  const base = { PATH: '/bin', Path: 'C:\\x', HOME: '/h', OPENAI_API_KEY: 'k1', MYTOOL_TOKEN: 't', RANDOM_VAR: 'r' };
  assert.deepEqual(Object.keys(buildChildEnv(base)).sort(), ['HOME', 'PATH', 'Path']);
  assert.deepEqual(Object.keys(buildChildEnv(base, [], ['mytool_token'])).sort(), ['HOME', 'MYTOOL_TOKEN', 'PATH', 'Path']);
  assert.equal(buildChildEnv(base, ['MYTOOL_TOKEN'], ['MYTOOL_TOKEN']).MYTOOL_TOKEN, undefined);
  const ok = { command: 'x', args_template: [], prompt_mode: 'stdin', billing_guard: { require_confirmed_flag: true } };
  assert.deepEqual(validateNodeConfig(ok).pass_env_keys, []);
  assert.throws(() => validateNodeConfig({ ...ok, pass_env_keys: ['bad key'] }), /pass_env_keys/);
});

test('stale state lock (dead owner, or ownerless and old) is reclaimed instead of blocking forever', async t => {
  for (const kind of ['dead-owner', 'ownerless-old']) {
    const root = fixture(t);
    fakeDriver(root, 'claude', claudeOK);
    const lock = path.join(root, 'state', '.state-lock');
    fs.mkdirSync(lock);
    if (kind === 'dead-owner') {
      fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: deadPid(), at: Date.now(), token: 'x' }));
    } else {
      const old = new Date(Date.now() - 60000);
      fs.utimesSync(lock, old, old);
    }
    const { receipt: r, code } = await run(root, flags);
    assert.equal(code, 0, kind);
    assert.equal(r.status, 'completed', kind);
  }
});

test('live state lock is respected and reports state_lock_busy', async t => {
  const root = fixture(t);
  fakeDriver(root, 'claude', claudeOK);
  const lock = path.join(root, 'state', '.state-lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now(), token: 'live' }));
  const { receipt: r, code } = await run(root, flags, request, { SIGNALBOX_LOCK_TIMEOUT_MS: '300' });
  assert.equal(code, 1);
  assert.equal(r.exit_reason, 'state_lock_busy');
  assert.equal(fs.existsSync(path.join(lock, 'owner.json')), true);
});

test('driver lease of a dead dispatch is reclaimed; live and quarantined leases are not', async t => {
  const stale = { node: 'claude', token: '00000000-0000-4000-8000-000000000000', task_id: 'old', started: new Date().toISOString() };

  let root = fixture(t);
  fakeDriver(root, 'claude', claudeOK);
  fakeDriver(root, 'agy', agyOK);
  writeLease(root, 'claude-0', { ...stale, pid: deadPid() });
  let res = await run(root, flags);
  assert.equal(res.receipt.node_used, 'claude');
  assert.equal(res.receipt.fallback_triggered, false);
  assert.ok(traceRows(root)[0].decisions[0].stale_lease_reclaimed);

  root = fixture(t);
  fakeDriver(root, 'claude', claudeOK);
  fakeDriver(root, 'agy', agyOK);
  writeLease(root, 'claude-0', { ...stale, pid: process.pid });
  res = await run(root, flags);
  assert.equal(res.receipt.node_used, 'agy');
  assert.equal(traceRows(root)[0].decisions[0].reason, 'busy');

  root = fixture(t);
  fakeDriver(root, 'claude', claudeOK);
  fakeDriver(root, 'agy', agyOK);
  writeLease(root, 'claude-0', { ...stale, pid: deadPid(), quarantined: true });
  res = await run(root, flags);
  assert.equal(res.receipt.node_used, 'agy');
  assert.equal(fs.existsSync(path.join(root, 'state', 'leases', 'claude-0.json')), true);
});

test('abandoned codex handoff leases expire by TTL while fresh ones keep their slot', async t => {
  const handoff = at => ({
    node: 'codex', token: '00000000-0000-4000-8000-000000000001', task_id: 'old', pid: deadPid(),
    started: new Date(at).toISOString(), handoff: true, handoff_at: at, allowed_paths: ['sample.txt'],
  });

  let root = fixture(t);
  for (const i of [0, 1]) writeLease(root, 'codex-' + i, handoff(Date.now() - 5 * 3600000));
  let res = await run(root, []);
  assert.equal(res.receipt.status, 'handoff_required');
  assert.ok(traceRows(root)[0].decisions.at(-1).stale_lease_reclaimed);

  root = fixture(t);
  for (const i of [0, 1]) writeLease(root, 'codex-' + i, handoff(Date.now() - 1000));
  res = await run(root, []);
  assert.equal(res.receipt.status, 'unavailable');

  root = fixture(t);
  const file = path.join(root, 'config', 'routing.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  c.handoff_lease_ttl_ms = 60000;
  fs.writeFileSync(file, JSON.stringify(c));
  for (const i of [0, 1]) writeLease(root, 'codex-' + i, handoff(Date.now() - 120000));
  assert.equal((await run(root, [])).receipt.status, 'handoff_required');
  fs.writeFileSync(file, JSON.stringify({ ...c, handoff_lease_ttl_ms: 10 }));
  assert.equal((await run(root, [])).receipt.exit_reason, 'invalid_handoff_ttl');
});

function customFixture(t, nodes) {
  const root = fixture(t);
  fs.copyFileSync(path.join(repoRoot, 'src', 'drivers', 'generic-cli.cjs'), path.join(root, 'src', 'drivers', 'generic-cli.cjs'));
  const git = args => assert.equal(spawnSync('git', args, { cwd: root }).status, 0);
  git(['init', '-q']);
  fs.writeFileSync(path.join(root, 'sample.txt'), 'base\n');
  git(['add', 'sample.txt']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base']);
  const cfg = path.join(root, 'config', 'nodes.custom.json');
  fs.writeFileSync(cfg, JSON.stringify({ custom_nodes: nodes }));
  const routingPath = path.join(root, 'config', 'routing.json');
  const routing = JSON.parse(fs.readFileSync(routingPath, 'utf8'));
  routing.intents.quick_check = [...Object.keys(nodes), 'codex'];
  fs.writeFileSync(routingPath, JSON.stringify(routing));
  return { root, extraEnv: { SIGNALBOX_CUSTOM_NODES_CONFIG: cfg } };
}

const customGuard = { require_confirmed_flag: true, strip_env_keys: [] };

test('custom node that writes into the main checkout is reported and never falls back', async t => {
  const { root, extraEnv } = customFixture(t, {});
  const mock = path.join(root, 'mock-writer.cjs');
  const victim = path.join(root, 'victim.txt');
  fs.writeFileSync(mock, `require('node:fs').writeFileSync(${JSON.stringify(victim)}, 'oops'); console.log('done');`);
  fs.writeFileSync(path.join(root, 'config', 'nodes.custom.json'), JSON.stringify({
    custom_nodes: { writer: { driver: 'generic-cli', command: process.execPath, args_template: [mock], prompt_mode: 'stdin', billing_guard: customGuard } },
  }));
  const routingPath = path.join(root, 'config', 'routing.json');
  const routing = JSON.parse(fs.readFileSync(routingPath, 'utf8'));
  routing.intents.quick_check = ['writer', 'codex'];
  fs.writeFileSync(routingPath, JSON.stringify(routing));

  const res = await run(root, ['--allow-node', 'writer', '--credits-off-confirmed'], { ...request, intent: 'quick_check' }, extraEnv);
  assert.equal(res.code, 1);
  assert.equal(res.receipt.status, 'failed');
  assert.equal(res.receipt.exit_reason, 'main_repo_modified');
  assert.equal(res.receipt.node_used, 'writer');
  const h = JSON.parse(fs.readFileSync(findFiles(root, /^node-health\.json$/)[0], 'utf8'));
  assert.equal(h.writer.reason, 'main_repo_modified');
});

test('oversized arg-mode prompt skips the node without a cooldown; .cmd shims are rejected on Windows', async t => {
  const { ARG_PROMPT_LIMIT_BYTES, validateNodeConfig } = require(path.join(repoRoot, 'src', 'drivers', 'generic-cli.cjs'));
  const base = { command: 'tool', args_template: ['{{prompt}}'], prompt_mode: 'arg', billing_guard: customGuard };
  assert.throws(() => validateNodeConfig({ ...base, command: 'C:\\tools\\agent.CMD' }, 'win32'), /\.cmd\/\.bat shims/);
  assert.doesNotThrow(() => validateNodeConfig({ ...base, command: '/usr/bin/agent.cmd' }, 'linux'));
  assert.doesNotThrow(() => validateNodeConfig({ ...base, command: 'C:\\tools\\agent.exe' }, 'win32'));

  const mock = 'mock-noop.cjs';
  const { root, extraEnv } = customFixture(t, {
    big: { driver: 'generic-cli', command: process.execPath, args_template: [mock, '{{prompt}}'], prompt_mode: 'arg', billing_guard: customGuard },
  });
  fs.writeFileSync(path.join(root, mock), "console.log('ok');");
  fs.writeFileSync(path.join(root, 'config', 'nodes.custom.json'), JSON.stringify({
    custom_nodes: { big: { driver: 'generic-cli', command: process.execPath, args_template: [path.join(root, mock), '{{prompt}}'], prompt_mode: 'arg', billing_guard: customGuard } },
  }));
  const body = { ...request, intent: 'quick_check', context_payload: 'x'.repeat(ARG_PROMPT_LIMIT_BYTES.other + 1000) };
  const res = await run(root, ['--allow-node', 'big', '--credits-off-confirmed'], body, extraEnv);
  assert.equal(res.receipt.node_used, 'codex');
  assert.equal(res.receipt.fallback_triggered, true);
  assert.equal(traceRows(root)[0].decisions[0].reason, 'prompt_too_large');
  const healthFiles = findFiles(root, /^node-health\.json$/);
  const h = healthFiles.length ? JSON.parse(fs.readFileSync(healthFiles[0], 'utf8')) : {};
  assert.equal(h.big, undefined);
});

test('AGY verified_version is configurable and passed to the driver', async t => {
  const root = fixture(t);
  const file = path.join(root, 'config', 'routing.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  fakeDriver(root, 'agy', `
fs.writeFileSync(path.join(__dirname, '..', '..', 'agy-args.json'), JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ exitCode: 0, status: 'SUCCESS', response: 'AGY_CFG_OK' }));`);
  c.nodes.agy.verified_version = '1.6.0';
  c.intents.quick_check = ['agy', 'codex'];
  fs.writeFileSync(file, JSON.stringify(c));
  const res = await run(root, ['--allow-agy'], { ...request, intent: 'quick_check' });
  assert.equal(res.receipt.output, 'AGY_CFG_OK');
  const args = JSON.parse(fs.readFileSync(path.join(root, 'agy-args.json'), 'utf8'));
  assert.equal(args[args.indexOf('--verified-version') + 1], '1.6.0');
  c.nodes.agy.verified_version = 'v1.6';
  fs.writeFileSync(file, JSON.stringify(c));
  assert.equal((await run(root, ['--allow-agy'], { ...request, intent: 'quick_check' })).receipt.exit_reason, 'unsafe_driver_settings');
});

// ---------------------------------------------------------------------------
// Patch Artifact contract (deliver_patch)
// ---------------------------------------------------------------------------

function claudeAnswers(text, capture = false) {
  return (capture ? "fs.writeFileSync(path.join(__dirname, '..', '..', 'captured-input'), fs.readFileSync(0, 'utf8'));\n" : '')
    + 'console.log(JSON.stringify({ exitCode: 0, stdoutJson: { type: \'result\', subtype: \'success\', is_error: false, result: '
    + JSON.stringify(text) + ' } }));';
}

function patchFixture(t, answer, capture = false) {
  const root = fixture(t);
  const git = args => assert.equal(spawnSync('git', args, { cwd: root }).status, 0);
  git(['init', '-q']);
  fs.writeFileSync(path.join(root, 'sample.txt'), 'base\n');
  git(['add', 'sample.txt']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base']);
  fakeDriver(root, 'claude', claudeAnswers(answer, capture));
  return root;
}

const patchRequest = { ...request, deliver_patch: true };
const goodDiff = 'diff --git a/sample.txt b/sample.txt\n--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1 @@\n-base\n+changed\n';

test('patch helpers: extractPatch prefers the last diff fence; prescreen rejects unreviewable shapes', () => {
  const { extractPatch, prescreenPatch } = require(path.join(repoRoot, 'src', 'patch.cjs'));
  const fenced = 'intro\n```js\nconsole.log(1)\n```\nmid\n```diff\n' + goodDiff + '```\nbye\n';
  assert.equal(extractPatch(fenced), goodDiff);
  assert.equal(extractPatch(goodDiff.trim()), goodDiff);
  assert.equal(extractPatch('just prose, no diff here'), null);
  assert.equal(extractPatch('```js\nnope\n```'), null);
  assert.equal(prescreenPatch(goodDiff).ok, true);
  const header = 'diff --git a/a b/a\n';
  for (const [body, reason] of [
    ['rename from a\nrename to b\n', 'unsupported_rename_or_copy'],
    ['GIT binary patch\nliteral 1\n', 'unsupported_binary'],
    ['Binary files a/a and b/a differ\n', 'unsupported_binary'],
    ['new file mode 120000\n', 'unsupported_file_mode'],
    ['new file mode 160000\n', 'unsupported_file_mode'],
  ]) assert.equal(prescreenPatch(header + body).reason, reason);
  assert.equal(prescreenPatch('diff --git "a/x y" "b/x y"\n').reason, 'unsupported_path_quoting');
  assert.equal(prescreenPatch('no header at all').reason, 'no_files');
  assert.equal(prescreenPatch(header + '+' + 'x'.repeat(600 * 1024) + '\n').reason, 'patch_too_large');
});

test('deliver_patch returns a verified patch artifact and never touches the main checkout', async t => {
  const root = patchFixture(t, 'Here is the fix:\n```diff\n' + goodDiff + '```\n', true);
  const { receipt: r, code } = await run(root, flags, patchRequest);
  assert.equal(code, 0);
  assert.equal(r.status, 'completed');
  const a = r.artifacts[0];
  assert.equal(a.type, 'patch');
  assert.equal(a.valid, true);
  assert.deepEqual(a.files, ['sample.txt']);
  assert.deepEqual(a.outside_scope, []);
  assert.match(a.sha256, /^[0-9a-f]{64}$/);
  assert.equal(a.patch, goodDiff);
  assert.equal(fs.readFileSync(path.join(root, 'sample.txt'), 'utf8'), 'base\n');
  assert.match(fs.readFileSync(path.join(root, 'captured-input'), 'utf8'), /patch_contract.*sample\.txt/s);
  assert.deepEqual(fs.existsSync(path.join(root, 'trees')) ? fs.readdirSync(path.join(root, 'trees')) : [], []);
  assert.equal(traceRows(root)[0].decisions[0].patch.valid, true);
});

test('deliver_patch rejects out-of-scope, unappliable and missing patches with a reason', async t => {
  const cases = [
    ['diff --git a/other.txt b/other.txt\nnew file mode 100644\n--- /dev/null\n+++ b/other.txt\n@@ -0,0 +1 @@\n+x\n', 'outside_scope'],
    ['diff --git a/sample.txt b/sample.txt\n--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1 @@\n-WRONG\n+changed\n', 'apply_failed'],
    ['No code, only prose.', 'no_patch_found'],
  ];
  for (const [diffText, reason] of cases) {
    const root = patchFixture(t, '```diff\n' + diffText + '```\n');
    const { receipt: r, code } = await run(root, flags, patchRequest);
    assert.equal(code, 1, reason);
    assert.equal(r.status, 'patch_rejected', reason);
    assert.equal(r.exit_reason, reason);
    assert.equal(r.artifacts[0].valid, false);
    assert.equal(fs.readFileSync(path.join(root, 'sample.txt'), 'utf8'), 'base\n');
    if (reason === 'outside_scope') assert.deepEqual(r.artifacts[0].outside_scope, ['other.txt']);
  }
});

test('deliver_patch request validation fails closed', async t => {
  const root = fixture(t);
  fakeDriver(root, 'claude', claudeOK);
  for (const [bad, reason] of [
    [{ require_write: true }, 'invalid_patch_request'],
    [{ allowed_paths: [] }, 'invalid_patch_request'],
    [{ deliver_patch: 'yes' }, 'invalid_scope'],
  ]) {
    const res = await run(root, flags, { ...patchRequest, ...bad });
    assert.equal(res.code, 1);
    assert.equal(res.receipt.exit_reason, reason);
  }
  assert.deepEqual(findFiles(root, /^called-/), []);
});

test('config() values are user-configurable within safe bounds', async t => {
  const argsCapture = `
const args = process.argv.slice(2);
fs.writeFileSync(path.join(__dirname, '..', '..', 'args.json'), JSON.stringify(args));
console.log(JSON.stringify({ exitCode: 0, stdoutJson: { type: 'result', subtype: 'success', is_error: false, result: 'CFG_OK' } }));`;
  const root = fixture(t);
  const file = path.join(root, 'config', 'routing.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  const withChanges = fn => {
    const copy = JSON.parse(JSON.stringify(c));
    fn(copy);
    fs.writeFileSync(file, JSON.stringify(copy));
  };

  fakeDriver(root, 'claude', argsCapture);
  withChanges(x => {
    x.nodes.claude = { model: 'opus', effort: 'high', allowed_subscription_types: ['pro', 'max'], verified_version: '2.2.0', unknown_quota: 'block' };
    x.limits.claude = 2;
    x.limits.codex = 3;
  });
  const ok = await run(root, flags);
  assert.equal(ok.receipt.output, 'CFG_OK');
  const args = JSON.parse(fs.readFileSync(path.join(root, 'args.json'), 'utf8'));
  assert.equal(args[args.indexOf('--model') + 1], 'opus');
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
  assert.equal(args[args.indexOf('--allowed-subscription-types') + 1], 'pro,max');
  assert.equal(args[args.indexOf('--verified-version') + 1], '2.2.0');
  assert.equal(args[args.indexOf('--unknown-quota') + 1], 'block');

  const bad = [
    [x => { x.nodes.claude.model = 'not a model'; }, 'unsafe_driver_settings'],
    [x => { x.nodes.claude.effort = 'ultra'; }, 'unsafe_driver_settings'],
    [x => { x.nodes.claude.allowed_subscription_types = []; }, 'unsafe_driver_settings'],
    [x => { x.nodes.claude.verified_version = '2.x'; }, 'unsafe_driver_settings'],
    [x => { x.nodes.claude.unknown_quota = 'maybe'; }, 'unsafe_driver_settings'],
    [x => { x.nodes.agy.useG1Credits = true; }, 'unsafe_driver_settings'],
    [x => { x.nodes.agy.model = 'bad model!'; }, 'unsafe_driver_settings'],
    [x => { x.limits.codex = 5; }, 'unsafe_limits'],
    [x => { x.limits.agy = 0; }, 'unsafe_limits'],
  ];
  for (const [mutate, reason] of bad) {
    withChanges(mutate);
    const res = await run(root, flags);
    assert.equal(res.code, 1);
    assert.equal(res.receipt.exit_reason, reason);
  }
});

// ---- wire protocol gate and relay pipeline (--chain) ----

const wireMod = require(path.join(repoRoot, 'src', 'wire.cjs'));
const okLine = (n, extra = 'f:src/a.js:+1/-0 v:P:1/1 e:- a:-') => `T${n} s:OK ${extra}`;

function chainDriver(dir, node, body) {
  // body receives `input` (prompt on stdin) and `n` (how many times this driver was started, 1-based)
  const reply = node === 'claude'
    ? "console.log(JSON.stringify({ exitCode: 0, stdoutJson: { type: 'result', subtype: 'success', is_error: false, result: out } }));"
    : "console.log(JSON.stringify({ exitCode: 0, status: 'SUCCESS', response: out }));";
  fakeDriver(dir, node,
    "const input = fs.readFileSync(0, 'utf8');\n" +
    "const n = fs.readFileSync(path.join(__dirname, '..', '..', 'called-" + node + "'), 'utf8').length;\n" +
    "fs.appendFileSync(path.join(__dirname, '..', '..', 'input-" + node + "-' + n), input);\n" +
    'let out;\n' + body + '\n' + reply);
}

function chainRun(root, args, body = request) {
  return run(root, args, body, { SIGNALBOX_ARTIFACT_DIR: path.join(root, 'artifacts') });
}

function leaseFiles(root) {
  const dir = path.join(root, 'state', 'leases');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

test('wire gate accepts valid micro-tagged lines and rejects prose, fences and bad status', () => {
  const good = ['T1 s:OK f:a.js:+1/-0 v:P:3/3 e:- a:-', 'T12 s:BLK f:- v:F:E1@t e:NF@entry_point a:x', 'T7\ts:OS f:- v:- e:OS@net a:-', 'T3 s:RTY f:- v:- e:- a:-  \n'];
  for (const line of good) assert.equal(wireMod.parseWire(line).ok, true, line);
  assert.equal(wireMod.parseWire('T1 s:OK f:a.js:+1/-0 v:P:3/3 e:- a:-').status, 'OK');
  const bad = [
    'Sure! Done.',
    '```\nT1 s:OK f:- v:- e:- a:-\n```',
    'T1 s:OK f:- v:- e:- a:-\nextra line',
    'T1 s:OK f:-\nv:- e:- a:-',
    'T1 s:DONE f:- v:- e:- a:-',
    'T1 s:ok f:- v:- e:- a:-',
    'T1 s:OK f:- v:- e:- ',
    'T1 s:OK f:two words v:- e:- a:-',
    '',
    null,
  ];
  for (const text of bad) {
    const r = wireMod.parseWire(text);
    assert.equal(r.ok, false, String(text));
    assert.equal(r.reason, 'INVALID_WIRE_FORMAT');
  }
  assert.equal(wireMod.WIRE_RE.test('T1 s:OK f:- v:- e:- a:-'), true);
});

test('wire gate retries once with RETRY_WIRE_ONLY, then blocks with e:SY@wire_gate', async () => {
  const prompts = [];
  const accepted = await wireMod.gate(async attempt => { prompts.push(attempt); return { output: attempt === 0 ? 'prose' : 'T1 s:OK f:- v:- e:- a:-' }; }, 1);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.attempts, 2);
  assert.deepEqual(prompts, [0, 1]);
  let calls = 0;
  const blocked = await wireMod.gate(async () => { calls++; return { output: 'still prose' }; }, 4);
  assert.equal(calls, 2);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.kind, 'wire');
  assert.equal(blocked.block, 'T4 s:BLK f:- v:- e:SY@wire_gate a:-');
  assert.equal(wireMod.parseWire(blocked.block).status, 'BLK');
  assert.match(wireMod.retryPrompt(1, false, 'CTX'), /^RETRY_WIRE_ONLY/);
  let driverCalls = 0;
  const driverFail = await wireMod.gate(async () => { driverCalls++; return { reason: 'timeout' }; }, 1);
  assert.equal(driverCalls, 1);
  assert.equal(driverFail.kind, 'driver');
});

test('--chain claude,agy relays the step-1 artifact path into step 2 and releases every lease', async t => {
  const root = fixture(t);
  chainDriver(root, 'claude', `if (!input.includes('AUTHORIZED_FIXTURE_TEXT')) process.exit(31);\nout = ${JSON.stringify(okLine(1))};`);
  chainDriver(root, 'agy', `out = ${JSON.stringify(okLine(2, 'f:- v:P:1/1 e:- a:relay'))};`);
  const { receipt: r, code } = await chainRun(root, [...flags, '--chain', 'claude,agy']);
  checkReceipt(r);
  assert.equal(code, 0, JSON.stringify(r));
  assert.equal(r.status, 'completed');
  assert.equal(r.node_used, 'agy');
  assert.equal(r.output, okLine(2, 'f:- v:P:1/1 e:- a:relay'));
  const artifact = path.join(root, 'artifacts', 'contract-test_step1.md');
  assert.equal(fs.readFileSync(artifact, 'utf8'), okLine(1) + '\n');
  assert.deepEqual(r.artifacts.map(a => [a.step, a.node, a.path]), [
    [1, 'claude', artifact], [2, 'agy', path.join(root, 'artifacts', 'contract-test_step2.md')],
  ]);
  const agyInput = fs.readFileSync(path.join(root, 'input-agy-1'), 'utf8');
  assert.ok(agyInput.includes(artifact), 'step 2 must receive the step-1 artifact path');
  assert.ok(!agyInput.includes('AUTHORIZED_FIXTURE_TEXT'), 'step 2 context is the artifact path, not the original payload');
  assert.deepEqual(leaseFiles(root), []);
  assert.equal(fs.readFileSync(path.join(root, 'called-claude'), 'utf8'), '1');
  assert.equal(fs.readFileSync(path.join(root, 'called-agy'), 'utf8'), '1');
  const row = JSON.parse(fs.readFileSync(findFiles(root, /\.jsonl$/)[0], 'utf8').trim().split('\n').at(-1));
  assert.deepEqual(row.decisions.map(d => [d.node, d.step, d.reason]), [['claude', 1, 'completed'], ['agy', 2, 'completed']]);
});

test('JSON stdin pipeline relays like --chain; conflicting or invalid specs fail closed', async t => {
  const root = fixture(t);
  chainDriver(root, 'claude', `out = ${JSON.stringify(okLine(1))};`);
  chainDriver(root, 'agy', `out = ${JSON.stringify(okLine(2))};`);
  const viaStdin = await chainRun(root, flags, { ...request, pipeline: ['claude', 'agy'] });
  assert.equal(viaStdin.receipt.status, 'completed', JSON.stringify(viaStdin.receipt));
  assert.deepEqual(leaseFiles(root), []);
  for (const bad of [
    { args: ['--chain', 'claude'], body: request },
    { args: ['--chain', 'claude,codex'], body: request },
    { args: ['--chain', 'claude,nope'], body: request },
    { args: ['--chain', 'claude,agy'], body: { ...request, pipeline: ['agy', 'claude'] } },
    { args: ['--chain', 'claude,agy'], body: { ...request, require_write: true } },
    { args: ['--chain', 'claude,agy', '--check'], body: request },
  ]) {
    const { receipt: r, code } = await chainRun(root, [...flags, ...bad.args], bad.body);
    assert.equal(code, 1, bad.args.join(' '));
    assert.equal(r.status, 'failed');
  }
  const unauthorized = await chainRun(root, ['--allow-claude', '--credits-off-confirmed', '--chain', 'claude,agy']);
  assert.equal(unauthorized.receipt.exit_reason, 'recipient_not_authorized');
  assert.equal(unauthorized.receipt.failed_step.node, 'agy');
  const dry = await chainRun(root, [...flags, '--dry-run', '--chain', 'claude,agy']);
  assert.equal(dry.receipt.status, 'dry_run');
  assert.equal(fs.readFileSync(path.join(root, 'called-claude'), 'utf8'), '1', 'only the first successful stdin run launched claude');
});

test('chain aborts on step-1 s:BLK without invoking step 2 and emits that step receipt', async t => {
  const root = fixture(t);
  const blk = 'T1 s:BLK f:- v:- e:NF@entry_point a:-';
  chainDriver(root, 'claude', `out = ${JSON.stringify(blk)};`);
  chainDriver(root, 'agy', "out = 'T2 s:OK f:- v:- e:- a:-';");
  const { receipt: r, code } = await chainRun(root, [...flags, '--chain', 'claude,agy']);
  checkReceipt(r);
  assert.equal(code, 1);
  assert.equal(r.status, 'chain_aborted');
  assert.equal(r.exit_reason, 'step_blk');
  assert.equal(r.node_used, 'claude');
  assert.equal(r.output, blk);
  assert.deepEqual(r.failed_step, { step: 1, node: 'claude', status: 'BLK', wire: blk });
  assert.equal(fs.existsSync(path.join(root, 'called-agy')), false, 'step 2 must never run');
  assert.equal(fs.existsSync(path.join(root, 'artifacts', 'contract-test_step1.md')), false);
  assert.deepEqual(leaseFiles(root), []);
});

test('chain aborts on s:OS and s:RTY, and on a step-2 failure keeps the step-1 artifact', async t => {
  for (const status of ['OS', 'RTY']) {
    const root = fixture(t);
    chainDriver(root, 'claude', `out = ${JSON.stringify(okLine(1))};`);
    chainDriver(root, 'agy', `out = 'T2 s:${status} f:- v:- e:OS@x a:-';`);
    const { receipt: r, code } = await chainRun(root, [...flags, '--chain', 'claude,agy']);
    assert.equal(code, 1);
    assert.equal(r.exit_reason, 'step_' + status.toLowerCase());
    assert.equal(r.failed_step.step, 2);
    assert.equal(r.failed_step.status, status);
    assert.equal(r.artifacts.length, 1);
    assert.deepEqual(leaseFiles(root), []);
  }
});

test('chain wire gate: one RETRY_WIRE_ONLY retry recovers, a second invalid reply halts with e:SY@wire_gate', async t => {
  const recover = fixture(t);
  chainDriver(recover, 'claude', `out = n === 1 ? 'Here is my analysis in prose.' : ${JSON.stringify(okLine(1))};`);
  chainDriver(recover, 'agy', `out = ${JSON.stringify(okLine(2))};`);
  const ok = await chainRun(recover, [...flags, '--chain', 'claude,agy']);
  assert.equal(ok.receipt.status, 'completed', JSON.stringify(ok.receipt));
  assert.equal(fs.readFileSync(path.join(recover, 'called-claude'), 'utf8'), '11');
  assert.doesNotMatch(fs.readFileSync(path.join(recover, 'input-claude-1'), 'utf8'), /RETRY_WIRE_ONLY/);
  const retryInput = fs.readFileSync(path.join(recover, 'input-claude-2'), 'utf8');
  assert.match(retryInput, /\nRETRY_WIRE_ONLY: /);
  assert.ok(retryInput.includes('AUTHORIZED_FIXTURE_TEXT'));
  assert.deepEqual(leaseFiles(recover), []);

  const halt = fixture(t);
  chainDriver(halt, 'claude', "out = '```\\nT1 s:OK f:- v:- e:- a:-\\n```';");
  chainDriver(halt, 'agy', `out = ${JSON.stringify(okLine(2))};`);
  const { receipt: r, code } = await chainRun(halt, [...flags, '--chain', 'claude,agy']);
  assert.equal(code, 1);
  assert.equal(r.status, 'chain_aborted');
  assert.equal(r.exit_reason, 'wire_gate');
  assert.deepEqual(r.failed_step, { step: 1, node: 'claude', status: 'INVALID_WIRE_FORMAT', wire: 'T1 s:BLK f:- v:- e:SY@wire_gate a:-' });
  assert.equal(fs.readFileSync(path.join(halt, 'called-claude'), 'utf8'), '11', 'at most one retry');
  assert.equal(fs.existsSync(path.join(halt, 'called-agy')), false);
  assert.deepEqual(leaseFiles(halt), []);
});
