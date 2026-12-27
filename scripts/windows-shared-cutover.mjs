import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync, lstatSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve, relative, isAbsolute, dirname } from 'node:path';
import {
  assertPrivateFile,
  writePrivateFileSync,
  windowsPowerShellEnvironment,
  closeWindowsPrivateStateBackend,
} from '../packages/codex-adapter/dist/desktop-platform.js';

const execute = promisify(execFile);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const path = resolve(process.argv[2] ?? '');
assertPrivateFile(path);
const planBytes = readFileSync(path);
if (planBytes.length > 2 * 1024 * 1024) throw new Error('Cutover plan exceeds its bound');
const plan = JSON.parse(planBytes.toString('utf8'));
if (
  plan.format !== 'agent-hub-windows-shared-cutover-v2' ||
  !Array.isArray(plan.files) ||
  !plan.files.length ||
  plan.files.length > 4096 ||
  ![
    plan.program,
    plan.configuration,
    plan.sharedState,
    plan.status,
    plan.backupConfiguration,
    plan.archive,
    plan.taskLauncher,
    plan.node,
  ].every((value) => typeof value === 'string' && isAbsolute(value)) ||
  ![plan.packageSha256, plan.configurationSha256, plan.taskLauncherSha256].every((value) =>
    /^[a-f0-9]{64}$/.test(value),
  ) ||
  !Number.isFinite(Date.parse(plan.expiresAt)) ||
  Date.parse(plan.expiresAt) < Date.now() ||
  Date.parse(plan.expiresAt) > Date.now() + 24 * 3600_000
)
  throw new Error('Invalid cutover plan');
const status = (phase, extra = {}) =>
  writePrivateFileSync(
    plan.status,
    JSON.stringify({
      phase,
      at: new Date().toISOString(),
      packageSha256: plan.packageSha256,
      ...extra,
    }),
    { mode: 0o600 },
  );
const inside = (root, child) => {
  const name = relative(root, child);
  return (
    name &&
    name !== '..' &&
    !name.startsWith('..\\') &&
    !name.startsWith('../') &&
    !isAbsolute(name)
  );
};
const publish = (destination, bytes, privateState = false) => {
  // Program sources are public artifacts and may inherit the program DACL.
  // Only private state, backups and new temporary bytes require private-file ACLs.
  for (let parent = dirname(destination); parent !== dirname(parent); parent = dirname(parent))
    if (existsSync(parent) && lstatSync(parent).isSymbolicLink())
      throw new Error('Program publication cannot follow a reparse point');
  mkdirSync(dirname(destination), { recursive: true });
  if (existsSync(destination) && !lstatSync(destination).isFile())
    throw new Error('Program publication requires a regular file');
  const temporary = destination + '.agent-hub-cutover-' + process.pid;
  if (privateState) writePrivateFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
  else writeFileSync(temporary, bytes, { flag: 'wx' });
  renameSync(temporary, destination);
};
assertPrivateFile(plan.archive);
if (digest(readFileSync(plan.archive)) !== plan.packageSha256)
  throw new Error('Frozen package changed');
const seen = new Set();
for (const file of plan.files) {
  if (
    !inside(plan.program, file.destination) ||
    ![file.source, file.backup].every((value) => typeof value === 'string' && isAbsolute(value)) ||
    !/^[a-f0-9]{64}$/.test(file.sha256) ||
    !(file.previousSha256 === null || /^[a-f0-9]{64}$/.test(file.previousSha256)) ||
    seen.has(file.destination.toLowerCase())
  )
    throw new Error('Invalid cutover artifact');
  seen.add(file.destination.toLowerCase());
  assertPrivateFile(file.source);
  if (digest(readFileSync(file.source)) !== file.sha256) throw new Error('Cutover source changed');
  if (existsSync(file.destination)) {
    if (digest(readFileSync(file.destination)) !== file.previousSha256)
      throw new Error('Preserve changed installed files');
  } else if (file.previousSha256 !== null) throw new Error('Installed file disappeared');
}
const powershell = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32/WindowsPowerShell/v1.0/powershell.exe',
);
const environment = windowsPowerShellEnvironment();
const restartHelper = plan.files.find(
  (file) => file.destination === join(plan.program, 'scripts/windows-host-restart-existing.ps1'),
)?.source;
if (!restartHelper) throw new Error('Existing task helper missing');
const task = (action) =>
  execute(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      restartHelper,
      '-Action',
      action,
      '-Program',
      plan.program,
      '-Node',
      plan.node,
      '-Configuration',
      plan.configuration,
      '-Launcher',
      plan.taskLauncher,
      '-LauncherSha256',
      plan.taskLauncherSha256,
    ],
    { windowsHide: true, env: environment, timeout: 55_000, maxBuffer: 4096 },
  );
let changed = false,
  stopped = false;
const applied = [];
try {
  assertPrivateFile(plan.configuration);
  const oldBytes = readFileSync(plan.configuration);
  if (digest(oldBytes) !== plan.configurationSha256) throw new Error('Host configuration changed');
  const configuration = JSON.parse(oldBytes.toString('utf8'));
  if (configuration.environment?.CODEX_RUNTIME_MODE !== 'desktop-runtime')
    throw new Error('Preserve an already changed Host transport');
  const stateDirectory = configuration.environment.HOST_AGENT_STATE_DIR;
  assertPrivateFile(join(stateDirectory, 'runtime.json'));
  if (JSON.parse(readFileSync(join(stateDirectory, 'runtime.json'), 'utf8')).hostId !== plan.hostId)
    throw new Error('Host identity changed');
  assertPrivateFile(join(plan.sharedState, 'config.json'));
  const shared = JSON.parse(readFileSync(join(plan.sharedState, 'config.json'), 'utf8'));
  if (
    shared.format !== 'agent-hub-windows-shared-v1' ||
    !/^ws:\/\/127\.0\.0\.1:\d+$/.test(shared.url)
  )
    throw new Error('Original shared configuration invalid');
  assertPrivateFile(shared.tokenFile);
  // Starting before the desktop is intentional. The updated Host stays online
  // and waits for a normal reopen; it never creates a replacement executor.
  writePrivateFileSync(plan.backupConfiguration, oldBytes, { mode: 0o600, flag: 'wx' });
  writePrivateFileSync(
    plan.backupConfiguration + '.runtime-snapshot',
    readFileSync(join(stateDirectory, 'runtime.json')),
    { mode: 0o600, flag: 'wx' },
  );
  status('installing-original-shared-transport');
  await task('stop');
  stopped = true;
  changed = true;
  for (const file of plan.files) {
    if (file.previousSha256 === file.sha256) continue;
    if (file.previousSha256 !== null)
      writePrivateFileSync(file.backup, readFileSync(file.destination), {
        mode: 0o600,
        flag: 'wx',
      });
    publish(file.destination, readFileSync(file.source));
    applied.push(file);
  }
  configuration.environment = {
    ...configuration.environment,
    CODEX_RUNTIME_MODE: 'shared-runtime',
    CODEX_SHARED_SERVER_URL: shared.url,
    CODEX_SHARED_SERVER_TOKEN_FILE: shared.tokenFile,
    CODEX_SHARED_DESKTOP_ORIGINAL: '1',
  };
  publish(plan.configuration, Buffer.from(JSON.stringify(configuration, null, 2) + '\n'), true);
  // A preserved periodic trigger may have run during publication. Stop that
  // exact task again so the final configuration is used by its next start.
  await task('stop');
  await task('start');
  stopped = false;
  const endpoint = `http://127.0.0.1:${configuration.environment.HOST_AGENT_PORT ?? '8794'}`;
  const token = readFileSync(join(stateDirectory, 'access-token'), 'utf8').trim();
  let health;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const response = await fetch(new URL('/healthz', endpoint), {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) {
        health = await response.json();
        break;
      }
    } catch {
      /* Read-only startup probe. */
    }
    await pause(1000);
  }
  if (health?.service !== 'host-agent' || !['ok', 'degraded'].includes(health.status))
    throw new Error('Updated Host did not become reachable');
  if (JSON.parse(readFileSync(join(stateDirectory, 'runtime.json'), 'utf8')).hostId !== plan.hostId)
    throw new Error('Updated Host identity changed');
  status('installed-waiting-for-normal-desktop-reopen', {
    hostId: plan.hostId,
    changedFiles: applied.length,
    hostHttpVerified: true,
    originalDesktopVerified: false,
    mobileSendVerified: false,
    modelTurnsStarted: 0,
  });
} catch (error) {
  let rollback = 'not-required';
  if (changed) {
    rollback = 'failed';
    try {
      await task('stop');
      stopped = true;
      publish(plan.configuration, readFileSync(plan.backupConfiguration), true);
      for (const file of applied.reverse())
        if (file.previousSha256 !== null && existsSync(file.backup))
          publish(file.destination, readFileSync(file.backup));
      await task('start');
      stopped = false;
      rollback = 'restored-original-files-and-configuration';
    } catch {
      /* Failed recovery is explicit; do not leak child stderr. */
    }
  } else if (stopped) {
    try {
      await task('start');
      stopped = false;
    } catch {
      rollback = 'original-task-restart-failed';
    }
  }
  status('cutover-failed', {
    errorType: error.name,
    code: typeof error.code === 'string' ? error.code : 'CUTOVER_NOT_VERIFIED',
    rollback,
  });
  process.exitCode = 1;
} finally {
  closeWindowsPrivateStateBackend();
}
