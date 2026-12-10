'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');

function hasUnverifiedPlaceholder(value) {
  return typeof value === 'string' && value.includes('_UNVERIFIED_');
}

// Per-argument prompt budget for prompt_mode "arg": Windows caps the whole command
// line near 32 KiB; Linux caps a single argument at 128 KiB.
const ARG_PROMPT_LIMIT_BYTES = { win32: 20000, other: 100000 };

function validateNodeConfig(cfg, platform = process.platform) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error('Invalid generic-cli node configuration.');
  }
  if (cfg.driver !== undefined && cfg.driver !== 'generic-cli') {
    throw new Error(`Unsupported driver for generic-cli: ${cfg.driver}`);
  }
  if (typeof cfg.command !== 'string' || !cfg.command.trim()) {
    throw new Error('Custom node command must be a non-empty string.');
  }
  if (hasUnverifiedPlaceholder(cfg.command)) {
    throw new Error(`Unverified placeholder detected in command: ${cfg.command}`);
  }
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(cfg.command.trim())) {
    throw new Error('On Windows, command must be the underlying .exe (or "node" with the script as first argument): .cmd/.bat shims cannot be spawned without a shell.');
  }
  if (!Array.isArray(cfg.args_template) || !cfg.args_template.every(a => typeof a === 'string')) {
    throw new Error('Custom node args_template must be an array of strings.');
  }
  for (const arg of cfg.args_template) {
    if (hasUnverifiedPlaceholder(arg)) {
      throw new Error(`Unverified placeholder detected in args_template: ${arg}`);
    }
  }
  if (!['arg', 'stdin'].includes(cfg.prompt_mode)) {
    throw new Error('Custom node prompt_mode must be "arg" or "stdin".');
  }
  const hasPromptToken = cfg.args_template.some(arg => arg.includes('{{prompt}}'));
  if (cfg.prompt_mode === 'arg' && !hasPromptToken) {
    throw new Error('prompt_mode "arg" requires at least one {{prompt}} placeholder in args_template.');
  }
  if (cfg.prompt_mode === 'stdin' && hasPromptToken) {
    throw new Error('prompt_mode "stdin" must not include {{prompt}} in args_template.');
  }
  const guard = cfg.billing_guard;
  if (!guard || typeof guard !== 'object' || Array.isArray(guard) || guard.require_confirmed_flag !== true) {
    throw new Error('billing_guard.require_confirmed_flag must be true (fail-closed).');
  }
  const stripKeys = guard.strip_env_keys ?? [];
  if (!Array.isArray(stripKeys) || !stripKeys.every(k => typeof k === 'string' && k.trim())) {
    throw new Error('billing_guard.strip_env_keys must be an array of non-empty strings.');
  }
  const passKeys = cfg.pass_env_keys ?? [];
  if (!Array.isArray(passKeys) || !passKeys.every(k => typeof k === 'string' && /^[A-Za-z_][A-Za-z0-9_()]*$/.test(k))) {
    throw new Error('pass_env_keys must be an array of environment variable names.');
  }
  if (cfg.extract_last_fence !== undefined && typeof cfg.extract_last_fence !== 'boolean') {
    throw new Error('extract_last_fence must be a boolean.');
  }
  return {
    command: cfg.command,
    args_template: cfg.args_template,
    prompt_mode: cfg.prompt_mode,
    pass_env_keys: passKeys,
    billing_guard: {
      require_confirmed_flag: true,
      strip_env_keys: stripKeys,
    },
    extract_last_fence: cfg.extract_last_fence === true,
  };
}

// Fail-closed environment: only these OS/locale basics reach the child by default.
// Anything else (including every *_API_KEY) must be opted in via `pass_env_keys`,
// and `strip_env_keys` always wins over both.
const BASE_ENV_PATTERN = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|PROGRAMDATA|ALLUSERSPROFILE|PUBLIC|USERNAME|USER|HOME|SHELL|LANG|LC_ALL|LC_CTYPE|TERM|XDG_CONFIG_HOME|XDG_CACHE_HOME|XDG_DATA_HOME|OS)$/i;

function buildChildEnv(baseEnv, stripKeys = [], passKeys = []) {
  const blocked = new Set(stripKeys.map(k => k.toLowerCase()));
  const passed = new Set(passKeys.map(k => k.toLowerCase()));
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    const lower = key.toLowerCase();
    if (blocked.has(lower)) continue;
    if (!BASE_ENV_PATTERN.test(key) && !passed.has(lower)) continue;
    env[key] = value;
  }
  return env;
}

function extractLastFence(text) {
  const source = String(text ?? '');
  const pattern = /```[^\r\n]*\r?\n([\s\S]*?)```/g;
  let last = null;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    last = match[1].replace(/\r?\n$/, '');
  }
  return last !== null ? last : source.trim();
}

function assertDetachedWorktree(workdir) {
  if (typeof workdir !== 'string' || !workdir.trim()) {
    throw new Error('generic-cli requires --workdir locked to a detached Git worktree.');
  }
  let stat;
  try {
    stat = fs.statSync(workdir);
  } catch {
    throw new Error('generic-cli workdir does not exist.');
  }
  if (!stat.isDirectory()) {
    throw new Error('generic-cli workdir must be a directory.');
  }
  const gitMarker = path.join(workdir, '.git');
  let markerStat;
  try {
    markerStat = fs.statSync(gitMarker);
  } catch {
    throw new Error('generic-cli workdir is not a Git worktree.');
  }
  if (!markerStat.isFile()) {
    throw new Error('generic-cli workdir must be a detached Git worktree, not the main repository root.');
  }
}

function runGenericNode(rawConfig, options) {
  const cfg = validateNodeConfig(rawConfig);
  const {
    prompt = '',
    workdir,
    timeout = 120000,
    checkOnly = false,
    creditsOffConfirmed = false,
    baseEnv = process.env,
  } = options;

  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 360000) {
    throw new Error('Invalid inference timeout.');
  }
  if (checkOnly) {
    if (workdir !== undefined) assertDetachedWorktree(workdir);
    return {
      exitCode: 0,
      status: 'SUCCESS',
      mode: 'check',
      promptMode: cfg.prompt_mode,
      extractLastFence: cfg.extract_last_fence,
      strippedEnvKeys: cfg.billing_guard.strip_env_keys,
      passedEnvKeys: cfg.pass_env_keys,
    };
  }
  if (!creditsOffConfirmed) {
    throw new Error('billing_guard requires --credits-off-confirmed before spawning a custom CLI.');
  }
  assertDetachedWorktree(workdir);
  const trimmedPrompt = String(prompt).replace(/^\uFEFF/, '').trim();
  if (!trimmedPrompt) {
    throw new Error('Provide the authorized prompt on UTF-8 stdin.');
  }

  if (cfg.prompt_mode === 'arg') {
    const limit = process.platform === 'win32' ? ARG_PROMPT_LIMIT_BYTES.win32 : ARG_PROMPT_LIMIT_BYTES.other;
    if (Buffer.byteLength(trimmedPrompt) > limit) {
      throw new Error(`prompt too large for prompt_mode "arg" (${Buffer.byteLength(trimmedPrompt)} > ${limit} bytes); use prompt_mode "stdin".`);
    }
  }
  const finalArgs = cfg.prompt_mode === 'arg'
    ? cfg.args_template.map(arg => arg.replace(/\{\{prompt\}\}/g, () => trimmedPrompt))
    : [...cfg.args_template];
  const childEnv = buildChildEnv(baseEnv, cfg.billing_guard.strip_env_keys, cfg.pass_env_keys);
  const result = spawnSync(cfg.command, finalArgs, {
    cwd: workdir,
    env: childEnv,
    input: cfg.prompt_mode === 'stdin' ? trimmedPrompt : '',
    encoding: 'utf8',
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    shell: false,
  });

  if (result.error) {
    throw new Error(`generic-cli spawn failed: ${result.error.code ?? result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join('\n').trim();
    throw new Error(`generic-cli failed (exit ${result.status ?? 'none'}): ${detail.slice(0, 400)}`);
  }

  const rawOut = result.stdout ?? '';
  const response = cfg.extract_last_fence ? extractLastFence(rawOut) : rawOut.trim();
  if (!response) {
    throw new Error('generic-cli returned empty output.');
  }
  return {
    exitCode: 0,
    status: 'SUCCESS',
    promptMode: cfg.prompt_mode,
    extractLastFence: cfg.extract_last_fence,
    response,
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      'config-file': { type: 'string' },
      workdir: { type: 'string' },
      'dispatch-timeout-ms': { type: 'string' },
      check: { type: 'boolean' },
      'credits-off-confirmed': { type: 'boolean' },
    },
  });
  if (!values['config-file']) {
    throw new Error('generic-cli requires --config-file <path>.');
  }
  const rawConfig = JSON.parse(fs.readFileSync(values['config-file'], 'utf8').replace(/^\uFEFF/, ''));
  const timeout = Number(values['dispatch-timeout-ms'] ?? 120000);
  const checkOnly = Boolean(values.check);
  const prompt = checkOnly ? '' : fs.readFileSync(0, 'utf8');
  const receipt = runGenericNode(rawConfig, {
    prompt,
    workdir: values.workdir,
    timeout,
    checkOnly,
    creditsOffConfirmed: Boolean(values['credits-off-confirmed']),
    baseEnv: process.env,
  });
  process.stdout.write(JSON.stringify(receipt) + '\n');
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}

module.exports = {
  ARG_PROMPT_LIMIT_BYTES,
  hasUnverifiedPlaceholder,
  validateNodeConfig,
  buildChildEnv,
  extractLastFence,
  assertDetachedWorktree,
  runGenericNode,
};
