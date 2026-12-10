'use strict';
const { spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
    : path.resolve(__dirname, '..', '..', 'config', 'local.json');
  try {
    return JSON.parse(readFileSync(localPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error('Local config file could not be read or parsed.');
  }
}

function resolveExecutable(configured) {
  if (configured) return expandHome(configured);
  if (process.platform === 'win32') {
    const candidate = path.join(os.homedir(), '.local', 'bin', 'agy.exe');
    if (existsSync(candidate)) return candidate;
  }
  return 'agy';
}

const defaultVerifiedVersion = '1.5.27';
const localConfig = loadLocalConfig();
const executable = resolveExecutable(process.env.SIGNALBOX_AGY_BIN || localConfig.agy?.executable);
const settingsDir = expandHome(process.env.SIGNALBOX_AGY_SETTINGS_DIR || localConfig.agy?.settings_dir || path.join(os.homedir(), '.gemini'));

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(SYSTEMROOT|WINDIR|SYSTEMDRIVE|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|COMSPEC|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|PROGRAMDATA|ALLUSERSPROFILE|PUBLIC|USERNAME|USER|HOME|SHELL|LANG|LC_ALL|LC_CTYPE|TERM|XDG_CONFIG_HOME|XDG_CACHE_HOME|OS|PATHEXT)$/i.test(key)
));
const systemRoot = process.env.SystemRoot || 'C:\\Windows';
if (process.platform === 'win32') {
  if (path.isAbsolute(executable)) {
    env.Path = [path.join(systemRoot, 'System32'), systemRoot].join(';');
  } else {
    env.Path = process.env.Path || process.env.PATH || [path.join(systemRoot, 'System32'), systemRoot].join(';');
  }
} else {
  env.PATH = process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
}
env.TEMP = env.TMP = os.tmpdir();

function run(cwd, operation, args, input, timeout = 120000) {
  const result = spawnSync(executable, args, {
    cwd, env, input, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join('\n').trim();
    if (
      operation === '/usage' &&
      result.status === 1 &&
      !result.error &&
      /^(?:error:\s*)?access is denied\.?$/i.test(detail)
    ) {
      throw Object.assign(new Error('AGY /usage (exit 1): Access is denied'), { code: 'USAGE_ACCESS_DENIED' });
    }
    const diagnostic = (result.stderr + '\n' + result.stdout).match(
      /Access is denied|not logged into Antigravity|authentication required|invalid model selection|quota exceeded|resource exhausted|deadline exceeded|unknown flag/i
    );
    throw new Error(`AGY ${operation} (exit ${result.status ?? 'none'}): ${result.error?.code ?? diagnostic?.[0] ?? 'CLI reported failure'}`);
  }
  return result.stdout;
}

function parseJson(source, operation) {
  try {
    return JSON.parse(source);
  } catch {
    throw new Error(`AGY ${operation}: invalid JSON.`);
  }
}

function checkProviderSettings() {
  for (const relative of ['antigravity-cli/settings.json', 'config/config.json', 'settings.json']) {
    const file = path.join(settingsDir, relative);
    if (!existsSync(file)) continue;
    const settings = parseJson(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), 'provider settings');
    for (const scope of [settings, settings.userSettings]) {
      if (scope?.modelProvider || scope?.gcp) {
        throw new Error('AGY provider or Google Cloud project is explicitly configured. Confirm subscription authentication before sending.');
      }
    }
  }
}

function main() {
  const { values } = parseArgs({
    options: {
      'dispatch-timeout-ms': { type: 'string' },
      'manual-quota-override-until': { type: 'string' },
      check: { type: 'boolean' },
      quota: { type: 'boolean' },
      'list-models': { type: 'boolean' },
      model: { type: 'string' },
      effort: { type: 'string' },
      'verified-version': { type: 'string', default: defaultVerifiedVersion },
    },
  });
  const verifiedVersion = values['verified-version'];
  if (!/^\d+\.\d+\.\d+$/.test(verifiedVersion)) throw new Error('Invalid --verified-version.');
  const timeout = Number(values['dispatch-timeout-ms'] ?? 120000);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 360000) throw new Error('Invalid inference timeout.');
  const until = values['manual-quota-override-until'];
  const fixedBudget = /orchestrator/i.test(values.model ?? '');
  const effort = values.effort ?? (fixedBudget ? 'default' : 'medium');
  if (!['low', 'medium', 'high', 'default'].includes(effort)) {
    throw new Error('Effort must be low, medium, high, or default.');
  }
  if (fixedBudget && effort !== 'default') throw new Error('AGY Orchestrator uses its fixed effort budget.');
  if (effort === 'default' && !values.model) throw new Error('Select an explicit model with --effort default.');
  const model = values.model ?? `gemini-4-hydrogen-${effort}`;
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(model)) throw new Error('Use a model slug from the AGY catalog.');
  const probeOnly = values.check || values.quota || values['list-models'];
  const prompt = probeOnly ? '' : readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!probeOnly && !prompt) throw new Error('Provide the authorized prompt on UTF-8 stdin.');
  checkProviderSettings();

  const cwd = mkdtempSync(path.join(os.tmpdir(), 'signalbox-agy-'));
  const config = cwd + '.json';
  try {
    const cliVersion = run(cwd, 'version detection', ['--version']).trim();
    const version = /^(\d+)\.(\d+)\.(0|[1-9]\d*)$/.exec(cliVersion);
    const [verifiedMajor, verifiedMinor, verifiedPatch] = verifiedVersion.split('.');
    if (!version || version[1] !== verifiedMajor || version[2] !== verifiedMinor || Number(version[3]) < Number(verifiedPatch)) {
      throw new Error(`AGY version ${version ? cliVersion : 'UNKNOWN'} is outside the supported patch series (${verifiedVersion} or newer in ${verifiedMajor}.${verifiedMinor}.x). Revalidate the subscription route and session settings.`);
    }
    writeFileSync(config, JSON.stringify({
      modelProvider: '',
      useG1Credits: false,
      toolPermission: 'strict',
      allowNonWorkspaceAccess: false,
      permissions: { allow: [], deny: [], ask: [] },
    }));
    let manualQuotaOverrideUntil;
    let quota;
    try {
      const account = parseJson(run(cwd, '/usage', ['--settings', config, '-p', '/usage', '--output-format', 'json']), '/usage');
      const groups = account.command?.data?.groups;
      if (account.status !== 'SUCCESS' || !Array.isArray(groups) || !groups.length) {
        throw new Error('AGY /usage did not confirm account quota.');
      }
      quota = groups.map(group => ({
        name: group.name,
        remaining: group.buckets.map(bucket => ({
          window: bucket.window,
          fraction: bucket.remaining_fraction,
          resetsAt: Date.parse(bucket.reset_time) > 0 ? bucket.reset_time : 'UNKNOWN',
        })),
      }));
    } catch (error) {
      if (
        error.code !== 'USAGE_ACCESS_DENIED' ||
        !(Date.parse(until) > Date.now()) ||
        values.quota ||
        values['list-models']
      ) throw error;
      manualQuotaOverrideUntil = until;
      quota = [];
    }

    if (values.quota) {
      process.stdout.write(JSON.stringify({ status: 'SUCCESS', cliVersion, quota }) + '\n');
      return;
    }
    const catalog = run(cwd, 'model catalog', ['models']).trim();
    if (values['list-models']) {
      process.stdout.write(JSON.stringify({ cliVersion, quota, catalog }) + '\n');
      return;
    }
    if (!catalog.split(/\r?\n/).some(row => row.trim().split(/\s+/, 1)[0] === model)) {
      throw new Error('The selected AGY model is absent from the current account catalog.');
    }
    const selection = ['--settings', config, '--model', model];
    if (effort !== 'default') {
      selection.push('--effort', effort);
      const actual = parseJson(run(cwd, '/effort', [...selection, '-p', '/effort', '--output-format', 'json']), '/effort');
      if (actual.status !== 'SUCCESS' || actual.response?.trim().toLowerCase() !== effort) {
        throw new Error('AGY could not confirm the selected model and effort.');
      }
    }
    if (manualQuotaOverrideUntil && !(Date.parse(until) > Date.now())) throw new Error('Manual quota window expired.');
    if (values.check) {
      process.stdout.write(JSON.stringify({ status: 'SUCCESS', cliVersion, model, effort, quota, manualQuotaOverrideUntil }) + '\n');
      return;
    }
    const remaining = quota.flatMap(group => group.remaining.map(bucket => bucket.fraction)).filter(Number.isFinite);
    if (!manualQuotaOverrideUntil && (!remaining.length || remaining.every(fraction => fraction <= 0))) {
      throw new Error('No remaining AGY subscription quota was confirmed.');
    }
    const input = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
    const output = run(cwd, 'inference', [
      ...selection, '--mode', 'plan',
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
      '--print-timeout', values['dispatch-timeout-ms'] ? Math.ceil(timeout / 1000) + 's' : '90s',
    ], input, timeout);
    const events = output.trim().split(/\r?\n/).map(line => parseJson(line, 'inference receipt'));
    const receipts = events.filter(event => event.event === 'result');
    const result = receipts[0]?.result;
    if (receipts.length !== 1 || result?.status !== 'SUCCESS' || typeof result.response !== 'string') {
      throw new Error(`AGY returned an unsuccessful or invalid JSON receipt (${result?.status ?? 'missing status'}).`);
    }
    process.stdout.write(JSON.stringify({
      exitCode: 0, status: result.status, cliVersion, model, effort, response: result.response,
      usage: result.usage, manualQuotaOverrideUntil,
    }) + '\n');
  } finally {
    if (existsSync(config)) unlinkSync(config);
    try {
      rmdirSync(cwd);
    } catch (error) {
      process.stderr.write(`Temporary AGY workspace cleanup: ${error.code}\n`);
    }
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
}
