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
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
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
  for (const changes of [{ limits: { ...c.limits, claude: 2 } }, { intents: { code_review: ['claude', 'claude', 'codex'] } }]) {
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
    assert.equal(row.subagent_guard, 'capped:1');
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
    assert.equal(row.subagent_guard, 'capped:0');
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
    fs.writeFileSync(file, JSON.stringify({ ...c, limits: { ...c.limits, claude: 2 } }));
    const overLimit = await run(root, flags);
    assert.equal(overLimit.code, 1);
    assert.equal(overLimit.receipt.exit_reason, 'unsafe_limits');
  }
});
