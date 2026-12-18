// M5.1: switch the DEV agent API to the M5 test settings with one-time tokens.
// Usage (Mac SSH terminal, in ~/workspace/project-oz): node scripts/agent-operation/m5/setup.mjs
//
// 1. Checks: target file, private state dir, .env.local (regular, 600, git-ignored, untracked),
//    DATABASE_URL is the dev app account on the local tunnel, current agent settings are the
//    known read-only baseline. Anything else stops before a change.
// 2. Saves the current agent API lines to <state>/env-before.json (600, never overwritten).
// 3. Generates one-time tokens and a fake approver ID into <state>/tokens.env (600).
// 4. Replaces .env.local in one atomic rename (new token hash + write scopes together).
// 5. Verifies the file and, without a token, that the dev server picked it up.
// Re-running after a failure is safe; re-running after success stops (run restore.mjs first).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { TARGET_FILE, loadTarget } from '../expect.mjs';
import {
  ENV_FILE,
  PROJECT,
  STATE_DIR,
  Stop,
  TOKENS_FILE,
  newTokens,
  privateDir,
  probeUntil,
  readPrivate,
  readTokens,
  safe,
  tokenHashes,
  tokensText,
  writeAtomic,
  writeNew,
} from './common.mjs';
import {
  buildM5,
  classify,
  guardDev,
  managedLines,
  otherLines,
  otherSha,
  parseEnv,
} from './envfile.mjs';

export const BACKUP_FILE = 'env-before.json';

/** Reads .env.local after checking it is a private, git-ignored, untracked file in the repo. */
export function readEnvFile(envFile, repoDir) {
  const rel = path.relative(repoDir, envFile);
  if (rel.startsWith('..') || path.isAbsolute(rel))
    throw new Stop('env_file', 'env file is outside the project');
  const text = readPrivate(envFile, 'env_file');
  const git = (args) =>
    execFileSync('git', ['-C', repoDir, ...args], { stdio: 'ignore' });
  try {
    git(['check-ignore', '-q', rel]);
  } catch {
    throw new Stop('env_file', 'env file is not git-ignored');
  }
  let tracked = true;
  try {
    git(['ls-files', '--error-unmatch', rel]);
  } catch {
    tracked = false;
  }
  if (tracked) throw new Stop('env_file', 'env file is tracked by git');
  return text;
}

const sameManaged = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export async function runSetup({
  envFile = ENV_FILE,
  stateDir = STATE_DIR,
  targetFile = TARGET_FILE,
  repoDir = PROJECT,
  random,
  now = () => new Date(),
  probe = (checks) => probeUntil(checks),
  crashAt = null,
  say = (s) => console.log(safe(s)),
} = {}) {
  const crash = (point) => {
    if (crashAt === point)
      throw new Error(`simulated interruption at ${point}`);
  };
  let dev;
  try {
    dev = loadTarget(targetFile).DEV;
  } catch (error) {
    throw new Stop('target', error.message);
  }
  privateDir(stateDir);
  const text = readEnvFile(envFile, repoDir);
  const env = parseEnv(text);
  guardDev(env, dev);
  const state = classify(env);
  if (state.state === 'm5')
    throw new Stop(
      'already_active',
      'M5 settings are already active; run restore.mjs first',
    );
  if (state.state !== 'baseline')
    throw new Stop(
      'unknown_settings',
      `agent settings are not the read-only baseline (${state.reason})`,
    );

  // 2. backup of the current agent lines (reused after an interrupted run, never overwritten)
  const backupPath = path.join(stateDir, BACKUP_FILE);
  const current = managedLines(env);
  if (fs.existsSync(backupPath)) {
    const saved = JSON.parse(readPrivate(backupPath, 'backup'));
    if (saved.envFile !== envFile || !sameManaged(saved.managed, current))
      throw new Stop(
        'backup_mismatch',
        `${BACKUP_FILE} exists but does not match the current settings; move it aside after checking`,
      );
    say('backup: reusing the existing env-before.json (same settings)');
  } else {
    writeNew(
      backupPath,
      `${JSON.stringify(
        {
          version: 1,
          createdAt: now().toISOString(),
          envFile,
          mode: fs.statSync(envFile).mode & 0o777,
          managed: current,
          otherSha256: otherSha(text),
        },
        null,
        2,
      )}\n`,
    );
    const check = JSON.parse(readPrivate(backupPath, 'backup'));
    if (!sameManaged(check.managed, current))
      throw new Stop('backup_verify', 'backup could not be read back');
    say('backup: saved env-before.json (agent API lines only, mode 600)');
  }
  crash('afterBackup');

  // 3. one-time tokens (any leftover from an interrupted run was never active)
  const tokens = newTokens(random);
  writeAtomic(path.join(stateDir, TOKENS_FILE), tokensText(tokens));
  const hashes = tokenHashes(readTokens(stateDir));
  if (hashes.general === classify(env).values.AGENT_API_TOKEN_SHA256)
    throw new Stop('token_reuse', 'new token equals the current one');
  say('tokens: one-time dev tokens and a fake approver ID saved (mode 600)');
  crash('afterTokens');

  // 4. one atomic switch: new token hash, write scopes and approval settings together
  const next = buildM5(text, hashes);
  const nextEnv = parseEnv(next);
  if (
    classify(nextEnv).state !== 'm5' ||
    otherLines(nextEnv).join('\n') !== otherLines(env).join('\n')
  )
    throw new Stop(
      'build',
      'could not build the M5 settings safely; nothing changed',
    );
  const mode = fs.statSync(envFile).mode & 0o777;
  writeAtomic(envFile, next, mode, {
    beforeRename: () => crash('beforeRename'),
  });
  crash('afterRename');

  // 5. verify
  const after = parseEnv(readEnvFile(envFile, repoDir));
  const v = classify(after);
  if (
    v.state !== 'm5' ||
    v.values.AGENT_API_TOKEN_SHA256 !== hashes.general ||
    v.values.AGENT_APPROVAL_TOKEN_SHA256 !== hashes.approval ||
    v.values.AGENT_APPROVER_SHA256 !== hashes.approver ||
    otherLines(after).join('\n') !== otherLines(env).join('\n')
  )
    throw new Stop(
      'verify',
      'env file is not as expected after the switch; run restore.mjs',
    );
  say(
    'env: M5 settings active (other lines unchanged, DATABASE_URL untouched)',
  );
  const p = await probe([
    { method: 'POST', path: '/api/agent/operations', expect: 401 },
    {
      method: 'POST',
      path: '/api/agent/approvals/00000000-0000-4000-8000-000000000000/reissue',
      expect: 401,
    },
  ]);
  say(
    p.ok
      ? 'probe: dev server reloaded the settings (write and approval routes answer 401 without a token)'
      : `probe: dev server has not picked up the settings yet (statuses ${p.last.join(',')}); restart the dev server (M5.2) and run status`,
  );
  say('SETUP_DONE');
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    process.exitCode = await runSetup();
  } catch (error) {
    console.log(
      safe(
        error instanceof Stop
          ? `STOP ${error.code}: ${error.message}`
          : `STOP error: ${error.message}`,
      ),
    );
    console.log(
      'nothing else was changed after this point; see README (실패 시 원복)',
    );
    process.exitCode = 2;
  }
}
