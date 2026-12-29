import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { promisify } from 'node:util';

// Only the synthetic emulator can reach this fixture, via an ephemeral adb reverse.
export async function androidLoopback({ directory, target, threadId, code, handle, beforeLookup }) {
  const serial = process.env.ANDROID_SERIAL;
  assert.match(serial || '', /^emulator-\d+$/);
  assert.match(code, /^[A-Za-z0-9_-]{16}$/);
  const local = JSON.parse(await readFile('.local/mobile-toolchain.json', 'utf8'));
  const adb = join(process.env.ANDROID_HOME || local.androidSdk, 'platform-tools', 'adb');
  const run = (...args) => execFileSync(adb, ['-s', serial, ...args], { encoding: 'utf8' }).trim();
  assert.equal(run('shell', 'getprop', 'ro.kernel.qemu'), '1');
  const installed = {};
  for (const [suffix, file] of [
    ['', 'debug/android-debug.apk'],
    ['.test', 'androidTest/debug/android-debug-androidTest.apk'],
  ]) {
    const name = 'com.codexmobile.personal.debug' + suffix;
    const apk = run('shell', 'pm', 'path', name).replace(/^package:/, '');
    assert.match(apk, /^\/data\/app\/[a-zA-Z0-9\/+=~._-]+\/base\.apk$/);
    const sha = run('shell', 'sha256sum', apk).split(/\s/)[0];
    const built = await readFile(join('.build/native/android/outputs/apk', file));
    assert.equal(sha, createHash('sha256').update(built).digest('hex'), 'Install current APKs using A1 first');
    installed[suffix ? 'testApkSha256' : 'apkSha256'] = sha;
  }
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync(process.env.OPENSSL_BIN || 'openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  const certificate = await readFile(cert);
  const fingerprint = createHash('sha256').update(new X509Certificate(certificate).raw).digest('hex');
  let endpoint, reverse;
  const requests = [];
  const server = createServer({ key: await readFile(key), cert: certificate }, async (request, response) => {
    const send = (status, data) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    try {
      const url = new URL(request.url, endpoint);
      const path = url.pathname;
      if (url.origin !== endpoint || request.headers.authorization?.startsWith('Bearer '))
        return send(403, {});
      if (path === '/host' && request.method === 'GET')
        return send(200, {
          version: 1, agentId: 'codex', name: '合成配对电脑', target, fingerprint,
          endpoints: [endpoint], endpointHints: [{ endpoint, networkKind: 'lan' }],
        });
      if (path !== '/v1/phone/pairing/claim' && !/^\/v1\/phone\/grants\/[\w-]+\/request$/.test(path))
        return send(404, {});
      requests.push({ method: request.method, path, query: Object.fromEntries(url.searchParams) });
      if (request.method === 'GET') await beforeLookup();
      if (!await handle(request, response, url)) send(404, {});
    } catch (error) {
      send(error.status || 500, { error: /^PHONE_\w+$/.test(error.message) ? error.message : 'UNKNOWN' });
    }
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    endpoint = 'https://127.0.0.1:' + port;
    run('reverse', '--no-rebind', 'tcp:' + port, 'tcp:' + port);
    reverse = 'tcp:' + port;
    const { stdout } = await promisify(execFile)(adb, [
      '-s', serial, 'shell', 'am', 'instrument', '-w', '-r',
      '-e', 'class', 'com.agenthub.android.MyHostGrantInteropTest',
      '-e', 'phoneOrigin', endpoint, '-e', 'phoneCode', code, '-e', 'phoneThread', threadId,
      'com.codexmobile.personal.debug.test/androidx.test.runner.AndroidJUnitRunner',
    ], { timeout: 90000, windowsHide: true }).catch(() => { throw new Error('Android instrumentation failed'); });
    if (!/OK \(1 test\)/.test(stdout) || !/INSTRUMENTATION_STATUS_CODE: 0\b/.test(stdout)) {
      const reason = stdout.split(/\r?\n/).filter(s => /Exception|Error|\.kt:\d+/.test(s)).slice(0, 10);
      throw new Error('Android test failed or skipped: ' + reason.join('\n').replaceAll(code, '[redacted]'));
    }
    assert.deepEqual(requests.map(r => r.method), ['POST', 'POST', 'GET', 'POST']);
    assert.equal(requests[0].path, '/v1/phone/pairing/claim');
    assert.equal(requests[3].path, requests[0].path);
    assert.equal(requests[1].path, requests[2].path);
    return { ...requests[2], installed };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (reverse) run('reverse', '--remove', reverse);
  }
}
