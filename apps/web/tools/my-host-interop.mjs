// Run explicitly against an installed acceptance APK + its instrumentation APK
// and a built My Host checkout. No real accounts, desktop IPC or model calls.
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createApp } from '../src/server.mjs';
import { hashPassword } from '../src/config.mjs';
import { listenForFetch } from '../test/helpers/http.mjs';

const [root, adbPath, serial] = process.argv.slice(2);
assert.match(serial, /^emulator-\d+$/);
const source = path => pathToFileURL(resolve(root, path)).href;
const adb = (...args) => cp.execFileSync(adbPath, ['-s', serial, ...args], { windowsHide: true, encoding: 'utf8' }).trim();
const pkg = 'com.codexmobile.personal.acceptance';
assert.equal(adb('get-state'), 'device');
assert.equal(adb('shell', 'getprop', 'ro.kernel.qemu'), '1');
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const { taskProcessEnvironment } = await import(source('scripts/task-process-environment.mjs'));
const { RuntimeSession, protectWindowsStateDirectory, protectWindowsStateFile } =
  await import(source('packages/codex-adapter/dist/index.js'));
const { startRuntimeServer } = await import(source('apps/host-agent/dist/runtime-server.js'));
const dir = await mkdtemp(join(tmpdir(), 'phone-interop-'));
const directory = join(dir, 'state'), workspace = join(dir, 'workspace'), trace = join(dir, 'starts');
const fixture = resolve(root, 'scripts/mobile/map-host-01-smoke.mjs');
const spawn = cp.spawn;
let server, app, browser, reverse;
let fixtureProcess;
try {
  await mkdir(workspace);
  await mkdir(directory, { mode: 0o700 });
  protectWindowsStateDirectory(directory);
  const mode = 'managed-runtime';
  const seed = new RuntimeSession({ directory, root: workspace, mode, name: 'phone-test' });
  const target = seed.readingTarget();
  seed.close();
  const key = () => randomBytes(32).toString('base64url');
  const bindings = [false, false, true].map(revoked => ({ publicKey: key(), token: key(), target, revoked }));
  const stateFile = join(directory, 'private-connections-v1.json');
  await writeFile(stateFile, JSON.stringify({ version: 1, bindings }), { flag: 'wx', mode: 0o600 });
  protectWindowsStateFile(stateFile);
  cp.spawn = (cmd, args, options) => {
    if (args?.[0] !== 'app-server') return spawn(cmd, args, options);
    assert.equal(cmd, fixture);
    return fixtureProcess = spawn(process.execPath, [fixture, 'app-server', trace],
      { ...options, env: taskProcessEnvironment(), windowsHide: true });
  };
  syncBuiltinESMExports();
  Object.assign(process.env, { CODEX_RUNTIME_MODE: mode, CODEX_EXECUTABLE: fixture,
    HOST_AGENT_BIND: '127.0.0.1', HOST_AGENT_PORT: '0', HOST_AGENT_DISCOVERY: '0',
    HOST_AGENT_ROOT: workspace, HOST_AGENT_STATE_DIR: directory, HOST_AGENT_TRANSFER_DIR: join(dir, 'transfer') });
  server = await startRuntimeServer();
  const port = server.server.address().port;
  const transport = index => async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: body ? 'POST' : 'GET',
      signal: AbortSignal.timeout(12000), redirect: 'error',
      headers: { Authorization: 'Bearer ' + bindings[index].token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined });
    if (!response.ok) throw Object.assign(new Error(path.split('?')[0] + ': ' + response.status), { status: response.status });
    return response.json();
  };
  const web = transport(1);
  await assert.rejects(transport(2)('/v1/workspace'), { status: 401 });
  const space = await web('/v1/workspace');
  assert.deepEqual(space.readTarget, target);
  const { hostId } = target;
  const query = new URLSearchParams({ hostId, target: JSON.stringify(target) });
  const { id: threadId } = await web('/v1/threads?' + query, {
    hostId, projectId: space.projects[0].id, clientOperationId: randomUUID(),
  });
  const devicePort = adb('reverse', 'tcp:0', 'tcp:' + port);
  assert.match(devicePort, /^\d+$/);
  reverse = 'tcp:' + devicePort;
  const messageId = randomUUID();
  async function instrument(step, turnId) {
    const input = JSON.stringify({ target, port: Number(devicePort), threadId, token: bindings[0].token, step, messageId, turnId });
    cp.execFileSync(adbPath, ['-s', serial, 'shell', 'run-as', pkg, 'sh', '-c', "'mkdir -p cache && cat > cache/my-host-interop.json'"],
      { input, windowsHide: true });
    const { stdout } = await promisify(cp.execFile)(adbPath, ['-s', serial, 'shell', 'am', 'instrument', '-w',
      '-e', 'class', 'com.agenthub.android.MyHostInteropTest', pkg + '.test/androidx.test.runner.AndroidJUnitRunner'],
      { windowsHide: true, timeout: 45000 });
    assert.match(stdout, /OK \(1 test\)/);
    console.log('Android:', step, 'OK');
  }
  await instrument('send');
  const scope = new URLSearchParams(query);
  scope.set('threadId', threadId);
  const first = await web('/v1/replies/status?' + scope + '&id=' + messageId);
  assert.equal(first.status, 'accepted');
  const firstTurn = first.receipt.turnId;
  assert.ok(firstTurn);
  let approved, revoked = false, sent = 0, lookups = 0, next;
  const grantId = randomUUID();
  const myHost = {
    async authorized(identity) {
      // Test-only, explicitly grant just the first test browser.
      approved ??= identity;
      if (revoked || approved.clientId !== identity.clientId) return [];
      return [{ ...approved, target, online: true, authorized: true, name: 'Test Host', canControl: true,
        grantId, expiresAt: Date.now() + 60000, async request(path, body) {
          const value = await web(path, body);
          if (path.startsWith('/v1/replies?')) {
            sent++; next = value;
            throw new Error('fixture: lose the response after acceptance');
          }
          if (path.startsWith('/v1/replies/status?')) lookups++;
          return value;
        } }];
    },
  };
  const password = key();
  app = createApp({ myHost, database: join(dir, 'web.sqlite'), username: 'admin', passwordHash: hashPassword(password),
    controlsEnabled: true, agentToken: key() });
  const origin = await listenForFetch(app.server);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const errors = [];
  page.setDefaultTimeout(12000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('response', resp => { if (resp.status() >= 400) console.log('Web HTTP', new URL(resp.url()).pathname, resp.status()); });
  await page.goto(origin);
  await page.fill('#password', password);
  await page.click('#login-button');
  await page.click(`[data-thread-id="${threadId}"]`);
  await page.locator('#messages').getByText('android-first').first().waitFor();
  const base = '/api/devices/' + new URL(page.url()).hash.split('/')[2];
  const read = async path => (await page.request.get(origin + base + path)).json();
  assert.equal((await read('/threads/' + threadId)).execution.turnId, firstTurn);
  const other = await browser.newContext();
  const login = await other.request.post(origin + '/api/login', { headers: { Origin: origin }, data: { username: 'admin', password } });
  assert.equal(login.status(), 200);
  assert.deepEqual((await (await other.request.get(origin + '/api/devices')).json()).devices, []);
  assert.equal((await other.request.get(origin + base + '/threads')).status(), 403);
  await other.close();
  console.log('Edge: same thread and turn, second browser denied');
  await web('/v1/stop?' + query, { hostId, threadId, turnId: firstTurn });
  await page.reload();
  await page.fill('#message', 'web-next');
  const lost = page.waitForResponse(r => r.url().endsWith('/send'));
  await page.click('#send-button');
  assert.equal((await lost).status(), 502);
  assert.ok(next?.turnId && next.turnId !== firstTurn);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#messages')?.textContent.includes('web-next') &&
    !Object.keys(localStorage).some(k => k.startsWith('codex-phone-pending:')));
  assert.ok(lookups > 0);
  await instrument('observe', next.turnId);
  assert.equal(sent, 1);
  assert.equal((await readFile(trace, 'utf8')).trim().split('\n').length, 2);
  revoked = true;
  assert.equal((await page.request.get(origin + base + '/threads/' + threadId)).status(), 403);
  assert.deepEqual(errors, []);
  console.log('PASS: 2 turns, 1 web POST, original receipt recovered, revoked browser denied; synthetic model and bindings');
} finally {
  await browser?.close();
  await app?.close();
  if (reverse) adb('reverse', '--remove', reverse);
  await server?.close();
  if (fixtureProcess && fixtureProcess.exitCode === null) {
    const exited = new Promise(resolve => fixtureProcess.once('exit', resolve));
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]);
    if (fixtureProcess.exitCode === null) fixtureProcess.kill('SIGTERM');
    if (fixtureProcess.exitCode === null) await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000))]);
  }
  cp.spawn = spawn;
  syncBuiltinESMExports();
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch (error) {
    if (error?.code !== 'EBUSY') throw error;
    console.warn('留存临时 Host 目录，Windows 数据库句柄尚未释放：', dir);
  }
}
