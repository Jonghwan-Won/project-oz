// M5.7: restore the read-only agent settings saved by setup.mjs and destroy the one-time tokens.
// Usage (Mac SSH terminal, in ~/workspace/project-oz): node scripts/agent-operation/m5/restore.mjs
//
// Only the agent API lines change, back to exactly what env-before.json saved; lines that
// someone changed after setup (outside the agent keys) are kept. If the agent lines themselves
// changed after setup, it stops instead of guessing. Safe to run again.
import fs from 'node:fs';
import path from 'node:path';
import { TARGET_FILE, loadTarget } from '../expect.mjs';
import {
  ENV_FILE,
  PROJECT,
  STATE_DIR,
  Stop,
  TOKENS_FILE,
  privateDir,
  probeUntil,
  readPrivate,
  readTokens,
  safe,
  tokenHashes,
  writeAtomic,
} from './common.mjs';
import {
  M5_SCOPES,
  classify,
  guardDev,
  managedLines,
  otherLines,
  otherSha,
  parseEnv,
  restoreText,
} from './envfile.mjs';
import { BACKUP_FILE, readEnvFile } from './setup.mjs';

const valueOf = (raw) =>
  raw === null ? undefined : raw.slice(raw.indexOf('=') + 1).trim();

export async function runRestore({
  envFile = ENV_FILE,
  stateDir = STATE_DIR,
  targetFile = TARGET_FILE,
  repoDir = PROJECT,
  now = () => new Date(),
  probe = (checks) => probeUntil(checks),
  crashAt = null,
  say = (s) => console.log(safe(s)),
} = {}) {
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
  const backupPath = path.join(stateDir, BACKUP_FILE);
  if (!fs.existsSync(backupPath) && state.state === 'baseline') {
    fs.rmSync(path.join(stateDir, TOKENS_FILE), { force: true });
    say(
      'env: nothing to restore (read-only settings active, no pending backup)',
    );
    say('RESTORE_DONE');
    return 0;
  }
  const saved = JSON.parse(readPrivate(backupPath, 'backup'));
  if (saved.version !== 1 || saved.envFile !== envFile || !saved.managed)
    throw new Stop(
      'backup',
      'env-before.json is not a backup of this env file',
    );
  const tokensPath = path.join(stateDir, TOKENS_FILE);
  const archive = () => {
    const dir = privateDir(path.join(stateDir, 'archive'));
    const stamp = now().toISOString().replace(/[:.]/g, '-');
    fs.renameSync(backupPath, path.join(dir, `env-before-${stamp}.json`));
    fs.rmSync(tokensPath, { force: true });
  };

  if (state.state === 'baseline') {
    if (JSON.stringify(managedLines(env)) !== JSON.stringify(saved.managed))
      throw new Stop(
        'baseline_mismatch',
        'read-only settings differ from the backup (rotated meanwhile?); nothing changed',
      );
    archive();
    say('env: already restored; leftover tokens file removed, backup archived');
    say('RESTORE_DONE');
    return 0;
  }
  if (state.state !== 'm5')
    throw new Stop(
      'unknown_settings',
      `agent settings are neither M5 nor baseline (${state.reason}); nothing changed`,
    );

  // The agent lines must be exactly what setup wrote (tokens file hashes + saved values).
  const h = tokenHashes(readTokens(stateDir));
  const v = state.values;
  const unchanged =
    v.AGENT_API_TOKEN_SHA256 === h.general &&
    v.AGENT_APPROVAL_TOKEN_SHA256 === h.approval &&
    v.AGENT_APPROVER_SHA256 === h.approver &&
    v.AGENT_API_SCOPES === M5_SCOPES &&
    [
      'AGENT_API_ENABLED',
      'AGENT_API_ENVIRONMENT',
      'AGENT_API_ALLOWED_HOSTS',
    ].every((k) => v[k] === valueOf(saved.managed[k]));
  if (!unchanged)
    throw new Stop(
      'changed_after_setup',
      'agent settings were changed after setup; check by hand, nothing changed',
    );

  const next = restoreText(text, saved.managed);
  const nextEnv = parseEnv(next);
  if (
    classify(nextEnv).state !== 'baseline' ||
    JSON.stringify(managedLines(nextEnv)) !== JSON.stringify(saved.managed) ||
    otherLines(nextEnv).join('\n') !== otherLines(env).join('\n')
  )
    throw new Stop(
      'build',
      'could not rebuild the saved settings; nothing changed',
    );
  const mode = fs.statSync(envFile).mode & 0o777;
  writeAtomic(envFile, next, mode, {
    beforeRename: () => {
      if (crashAt === 'beforeRename')
        throw new Error('simulated interruption at beforeRename');
    },
  });
  if (crashAt === 'afterRename')
    throw new Error('simulated interruption at afterRename');
  const after = parseEnv(readEnvFile(envFile, repoDir));
  if (JSON.stringify(managedLines(after)) !== JSON.stringify(saved.managed))
    throw new Stop(
      'verify',
      'env file is not as saved after restore; check by hand',
    );
  if (otherSha(next) !== saved.otherSha256)
    say(
      'note: other (non-agent) lines changed since setup; they were kept as they are',
    );
  archive();
  say(
    'env: read-only settings restored; one-time tokens deleted; backup archived',
  );
  const p = await probe([
    { method: 'POST', path: '/api/agent/operations', expect: 404 },
    { method: 'GET', path: '/api/agent/posts', expect: 401 },
  ]);
  say(
    p.ok
      ? 'probe: write routes are off (404) and the read API is on (401 without a token)'
      : `probe: dev server has not picked up the restore yet (statuses ${p.last.join(',')}); restart the dev server and run verify-dev-api.sh`,
  );
  say('RESTORE_DONE');
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    process.exitCode = await runRestore();
  } catch (error) {
    console.log(
      safe(
        error instanceof Stop
          ? `STOP ${error.code}: ${error.message}`
          : `STOP error: ${error.message}`,
      ),
    );
    console.log('see README (실패 시 원복) before running anything else');
    process.exitCode = 2;
  }
}
