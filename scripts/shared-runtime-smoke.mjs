import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexRuntime, CodexRejection } from '../packages/codex-adapter/dist/runtime.js';
import { sharedCatalogPage } from '../packages/codex-adapter/dist/shared-catalog.js';
import { DesktopChatActions } from '../packages/codex-adapter/dist/desktop-chat-actions.js';
import { DesktopWorkspaceManagement } from '../packages/codex-adapter/dist/desktop-workspace-management.js';
import { RuntimeSession } from '../packages/codex-adapter/dist/runtime-session.js';
import { writePrivateFileSync } from '../packages/codex-adapter/dist/desktop-platform.js';

// A deliberately small WS peer verifies frame boundaries, connection isolation,
// immutable management receipts and loss after dispatch. This is auxiliary evidence.
const connections = new Set(),
  calls = [];
let historyMode = 'legacy';
let windowFixture = false;
let controlFixtureStatus = 'active';
let controlFixtureWrongId = false;
let controlFixtureWrongCwd = false;
let metadataArchived = false,
  metadataProjectExists = true;
const legacyTurns = () =>
  historyMode === 'legacy'
    ? [
        {
          id: 'active-turn',
          status: turnStatus,
          items: [
            {
              id: 'legacy-user',
              type: 'userMessage',
              content: [{ type: 'text', text: 'legacy history' }],
            },
          ],
        },
      ]
    : [];
let turnStatus = 'inProgress',
  injectLive = false;
const send = (socket, value) => {
  const body = Buffer.from(JSON.stringify(value));
  const header =
    body.length < 126
      ? Buffer.from([0x81, body.length])
      : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
  socket.write(Buffer.concat([header, body]));
};
const server = createServer();
server.on('upgrade', (request, socket) => {
  const accept = createHash('sha1')
    .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
      accept +
      '\r\n\r\n',
  );
  connections.add(socket);
  socket.on('close', () => connections.delete(socket));
  let bytes = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    bytes = Buffer.concat([bytes, chunk]);
    while (bytes.length >= 6) {
      const opcode = bytes[0] & 15;
      let size = bytes[1] & 127,
        offset = 2;
      if (size === 126) {
        if (bytes.length < 8) return;
        size = bytes.readUInt16BE(2);
        offset = 4;
      }
      assert.notEqual(size, 127);
      assert(bytes[1] & 128, 'Client WS frames must be masked');
      if (bytes.length < offset + 4 + size) return;
      const mask = bytes.subarray(offset, offset + 4),
        payload = Buffer.from(bytes.subarray(offset + 4, offset + 4 + size));
      bytes = bytes.subarray(offset + 4 + size);
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index % 4];
      if (opcode === 8) {
        socket.end(Buffer.from([0x88, 0]));
        return;
      }
      assert.equal(opcode, 1);
      const message = JSON.parse(payload.toString());
      calls.push(message);
      if (message.id === undefined || !message.method) continue;
      if (message.method === 'lose-after-write') {
        socket.destroy();
        continue;
      }
      if (message.method === 'reject') {
        send(socket, { id: message.id, error: { code: -32600, message: 'definitive rejection' } });
        continue;
      }
      if (message.method === 'thread/delete') {
        socket.destroy();
        continue;
      }
      if (message.method === 'numeric-request') {
        send(socket, {
          id: 712,
          method: 'item/tool/requestUserInput',
          params: { threadId: 'test' },
        });
      }
      let result =
        message.method === 'initialize'
          ? { userAgent: 'fixture' }
          : message.method === 'thread/read'
            ? {
                thread: {
                  id: message.params.threadId,
                  cwd: directory,
                  historyMode,
                  status: { type: 'active' },
                  turns: legacyTurns(),
                },
              }
            : { method: message.method };
      if (message.method === 'thread/archive' && message.params.threadId === 'metadata-loaded')
        metadataArchived = true;
      if (message.method === 'thread/list')
        result = {
          data: metadataArchived && message.params.archived ? [{ id: 'metadata-loaded' }] : [],
          nextCursor: null,
        };
      if (message.method === 'project/delete') metadataProjectExists = false;
      if (message.method === 'project/list')
        result = {
          data: metadataProjectExists ? [{ id: 'metadata-project' }] : [],
          nextCursor: null,
        };
      if (message.method === 'thread/resume')
        result = { thread: { id: message.params.threadId, historyMode, turns: legacyTurns() } };
      if (message.method === 'thread/turns/list')
        result = { data: [{ id: 'active-turn', status: turnStatus, items: [] }], nextCursor: null };
      if (message.method === 'thread/items/list') {
        result = {
          data: [
            {
              turnId: 'active-turn',
              item: {
                id: 'active-tool',
                type: 'commandExecution',
                command: 'fixture',
                status: turnStatus,
                aggregatedOutput: 'TOOL_OUTPUT',
                exitCode: null,
              },
            },
          ],
          nextCursor: null,
        };
        if (injectLive) {
          injectLive = false;
          turnStatus = 'interrupted';
          send(socket, {
            method: 'item/commandExecution/outputDelta',
            params: {
              threadId: 'history-fixture',
              turnId: 'active-turn',
              itemId: 'active-tool',
              delta: '_LIVE_DELTA',
            },
          });
          send(socket, {
            method: 'turn/completed',
            params: {
              threadId: 'history-fixture',
              turn: { id: 'active-turn', status: 'interrupted', items: [] },
            },
          });
        }
      }
      if (windowFixture) {
        if (message.method === 'thread/list')
          result = {
            data: message.params.archived
              ? []
              : [
                  {
                    id: 'outside-catalog',
                    cwd: join(directory, 'old-directory'),
                    source: 'vscode',
                  },
                  { id: 'background-run', cwd: directory, source: 'appServer' },
                  { id: 'inside-catalog', cwd: join(directory, 'allowed'), source: 'vscode' },
                  { id: 'outside-command', cwd: directory, source: 'vscode' },
                  { id: 'moved-directory', cwd: join(directory, 'missing'), source: 'vscode' },
                ],
            nextCursor: null,
          };
        if (
          message.method === 'thread/read' &&
          ['inside-catalog', 'moved-directory'].includes(message.params.threadId)
        )
          result = {
            thread: {
              id: message.params.threadId,
              cwd: join(
                directory,
                message.params.threadId === 'inside-catalog' ? 'allowed' : 'missing',
              ),
              status: { type: controlFixtureStatus },
            },
          };
        if (
          message.method === 'thread/resume' &&
          ['inside-catalog', 'outside-catalog', 'outside-command', 'moved-directory'].includes(
            message.params.threadId,
          )
        ) {
          result = {
            thread: {
              id: controlFixtureWrongId ? 'wrong-thread' : message.params.threadId,
              cwd: controlFixtureWrongCwd
                ? join(directory, 'wrong-directory')
                : message.params.threadId === 'inside-catalog'
                  ? join(directory, 'allowed')
                  : message.params.threadId === 'moved-directory'
                    ? join(directory, 'missing')
                    : directory,
              status: { type: 'active' },
              turns: [],
            },
            initialTurnsPage: {
              data: [{ id: 'active-turn', status: 'inProgress', items: [] }],
            },
          };
        }
        if (message.method === 'thread/items/list') {
          const earlier = message.params.cursor === 'previous-page';
          result = {
            data: [
              {
                turnId: earlier ? 'first-turn' : 'second-turn',
                item: {
                  type: 'agentMessage',
                  id: earlier ? 'older' : 'recent',
                  text: 'fixture reply',
                },
              },
            ],
            nextCursor: earlier ? null : 'previous-page',
          };
        }
      }
      send(socket, { id: message.id, result });
    }
  });
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const url = 'ws://127.0.0.1:' + server.address().port;
const directory = await mkdtemp(join(tmpdir(), 'shared-runtime-'));
const first = new CodexRuntime({ mode: 'shared-runtime', sharedWebsocketUrl: url });
const second = new CodexRuntime({ mode: 'shared-runtime', sharedWebsocketUrl: url });
let broker, session, desktop;
try {
  for (const value of ['ws://example.invalid:1234', url + '?secret=x', 'wss://127.0.0.1:1234']) {
    await assert.rejects(
      new CodexRuntime({ mode: 'shared-runtime', sharedWebsocketUrl: value }).connect(),
      /explicit local/,
    );
  }
  await first.connect();
  await second.connect();
  let requestId;
  first.onRequest = (id) => {
    requestId = id;
    first.rejectRequest(id);
  };
  await first.call('numeric-request');
  assert.equal(requestId, 712);
  await assert.rejects(
    first.call('reject'),
    (error) => error instanceof CodexRejection && error.code === -32600,
  );
  first.close();
  assert.equal((await second.call('still-alive')).method, 'still-alive');
  const target = {
    agentId: 'codex',
    hostId: 'host-fixture',
    workspaceId: 'workspace-fixture',
    runtimeId: 'shared-runtime',
  };
  broker = new DesktopChatActions(
    directory,
    target.hostId,
    '/never-spawn',
    directory,
    async () => {},
    url,
  );
  const intent = {
    hostId: target.hostId,
    target,
    threadId: 'thread-fixture',
    clientOperationId: randomUUID(),
    action: 'archive',
  };
  assert.equal((await broker.submit(intent)).phase, 'confirmed');
  assert.equal((await broker.submit(intent)).phase, 'confirmed');
  assert.equal(calls.filter((call) => call.method === 'thread/archive').length, 1);
  const lost = { ...intent, clientOperationId: randomUUID(), action: 'delete' };
  assert.equal((await broker.submit(lost)).phase, 'outcome-unknown');
  assert.equal((await broker.submit(lost)).phase, 'outcome-unknown');
  assert.equal(
    calls.filter((call) => call.method === 'thread/delete').length,
    1,
    'Unknown lifecycle result is never replayed',
  );
  await assert.rejects(second.call('lose-after-write'), /connection closed|uncertain/i);
  const pages = [];
  const catalog = {
    async call(method, params) {
      assert.equal(method, 'thread/list');
      pages.push(params);
      return {
        data: [{ id: params.archived ? 'archived' : 'active' }],
        nextCursor: params.archived || params.cursor ? null : 'next-active',
      };
    },
  };
  const page = await sharedCatalogPage(catalog);
  assert.deepEqual(
    page.threads.map((thread) => thread.archived),
    [false, true],
  );
  await sharedCatalogPage(catalog, page.nextCursor);
  assert.equal(
    pages.length,
    3,
    'Exhausted archive page is not restarted while active catalog continues',
  );
  assert.equal(pages.at(-1).cursor, 'next-active');
  const metadata = new DesktopWorkspaceManagement('/never-spawn-metadata', directory, url);
  const beforeMetadata = calls.length;
  let preflight = 0;
  await metadata.execute('threads:archive', 'metadata-loaded', async () => {
    preflight++;
  });
  assert.equal(await metadata.verify('threads:archive', 'metadata-loaded'), true);
  await metadata.execute('projects:delete', 'metadata-project', async () => {
    preflight++;
  });
  assert.equal(await metadata.verify('projects:delete', 'metadata-project'), true);
  const written = calls.length;
  await assert.rejects(
    metadata.execute('threads:archive', 'must-not-write', async () => {
      throw new Error('target changed');
    }),
    /target changed/,
  );
  assert.equal(calls.slice(written).filter((v) => v.method === 'thread/archive').length, 0);
  assert.equal(preflight, 2);
  assert(
    !calls
      .slice(beforeMetadata)
      .some((v) => ['thread/start', 'thread/resume', 'turn/start'].includes(v.method)),
  );
  session = new RuntimeSession({
    mode: 'shared-runtime',
    sharedWebsocketUrl: url,
    directory: join(directory, 'session'),
    root: directory,
    name: 'Boundary fixture',
  });
  await session.connect();
  const legacy = await session.open('history-fixture');
  assert(legacy.messages.some((item) => item.text.includes('legacy history')));
  assert.equal(
    calls.filter((call) => call.method === 'thread/items/list').length,
    0,
    'Unmigrated legacy history does not support rich items',
  );
  historyMode = 'paginated';
  const live = await session.open('history-fixture');
  assert(
    live.messages.some(
      (item) => item.kind === 'commandExecution' && item.detail.includes('TOOL_OUTPUT'),
    ),
    'After desktop history migration, shared history must use official rich items',
  );
  injectLive = true;
  const refreshed = await session.open('history-fixture');
  assert.equal(refreshed.runtime.state, 'idle');
  assert.equal(
    refreshed.thread.lastTurnStatus,
    'interrupted',
    'An older in-flight read cannot resurrect a stopped turn',
  );
  assert(
    refreshed.messages.some(
      (item) => item.detail.includes('TOOL_OUTPUT_LIVE_DELTA') && item.status === 'interrupted',
    ),
    'History refresh preserves verified streaming output and the terminal status',
  );
  windowFixture = true;
  const allowed = join(directory, 'allowed');
  await mkdir(allowed);
  const capabilityFile = join(directory, 'fixture-capability');
  // The authenticated transport rejects group/other bits even under a normal POSIX umask.
  writePrivateFileSync(capabilityFile, 'fixture-capability-token-for-window-tests', {
    flag: 'wx',
    mode: 0o600,
  });
  desktop = new RuntimeSession({
    directory: join(directory, 'original-desktop'),
    root: allowed,
    name: 'Fixture original desktop',
    mode: 'shared-runtime',
    sharedWebsocketUrl: url,
    sharedWebsocketTokenFile: capabilityFile,
    sharedDesktopOriginal: true,
  });
  await desktop.connect();
  assert.equal(desktop.ready, true, 'The authenticated fixture must connect before testing scope');
  await assert.rejects(desktop.refreshHistory('outside-catalog', undefined, true), { status: 403 });
  await desktop.workspace();
  await assert.rejects(desktop.refreshHistory('outside-unlisted', undefined, true), {
    status: 403,
  });
  await assert.rejects(desktop.refreshHistory('background-run', undefined, true), { status: 403 });
  const beforeWindow = calls.length;
  const [head, concurrentOutside] = await Promise.all([
    desktop.refreshHistory('outside-catalog', undefined, true),
    desktop.refreshHistory('outside-catalog', undefined, true),
  ]);
  const beforeEarlier = calls.length;
  const prior = await desktop.refreshHistory('outside-catalog', head.nextCursor, true);
  assert.equal(head.runtime.canControl, true);
  assert.equal(concurrentOutside.runtime.canControl, true);
  assert.equal(head.synchronization.state, 'live');
  assert.equal(head.historyWindow.kind, 'latest');
  assert.equal(prior.historyWindow.kind, 'earlier');
  assert.deepEqual(
    head.messages.map((item) => item.id),
    ['recent'],
  );
  assert.deepEqual(
    prior.messages.map((item) => item.id),
    ['older'],
  );
  assert.equal(
    calls.slice(beforeWindow).filter((call) => call.method === 'thread/resume').length,
    1,
    'Concurrent outside-root desktop reads join the original executor once',
  );
  assert.deepEqual(
    calls.slice(beforeEarlier).map(({ method }) => method),
    ['thread/read', 'thread/items/list'],
    'Earlier history pages do not join or start execution',
  );
  assert.equal((await desktop.open('outside-catalog')).runtime.canControl, true);
  assert.throws(() => desktop.allowedPath(directory), { status: 403 });
  await assert.rejects(desktop.open('outside-unlisted'), { status: 403 });
  await assert.rejects(desktop.open('background-run'), { status: 403 });
  assert(!calls.slice(beforeWindow).some((call) => call.method.startsWith('turn/')));
  assert(!calls.slice(beforeWindow).some((call) => call.method === 'thread/start'));
  const beforeCommandOpen = calls.length;
  assert.equal((await desktop.open('outside-command')).runtime.canControl, true);
  assert.equal(
    calls.slice(beforeCommandOpen).filter((call) => call.method === 'thread/resume').length,
    1,
    'Command recovery after a cold Host start admits catalog-confirmed outside-root chats',
  );
  assert.equal(
    (await desktop.refreshHistory('moved-directory', undefined, true)).runtime.canControl,
    true,
    'An obsolete file directory is not itself a desktop control policy',
  );
  const beforeControl = calls.length;
  const [controlled, concurrentControl] = await Promise.all([
    desktop.refreshHistory('inside-catalog', undefined, true),
    desktop.refreshHistory('inside-catalog', undefined, true),
  ]);
  assert.equal(controlled.runtime.canControl, true);
  assert.equal(concurrentControl.runtime.canControl, true);
  assert.equal(controlled.runtime.turnId, 'active-turn');
  assert.equal(controlled.synchronization.state, 'live');
  assert.equal(
    calls.slice(beforeControl).filter((call) => call.method === 'thread/resume').length,
    1,
    'Concurrent mobile reads join once without starting or replaying a turn',
  );
  const resume = calls.slice(beforeControl).find((call) => call.method === 'thread/resume');
  assert.deepEqual(resume.params, {
    threadId: 'inside-catalog',
    excludeTurns: true,
    initialTurnsPage: { limit: 1, sortDirection: 'desc', itemsView: 'summary' },
  });
  assert(!calls.slice(beforeControl).some((call) => call.method.startsWith('turn/')));
  const workspace = await desktop.workspace();
  assert.equal(workspace.agentConnectionState.runtimeConnected, true);
  assert.equal(workspace.agentConnectionState.target.runtimeId, 'desktop-runtime');
  await desktop.refreshHistory('inside-catalog', controlled.nextCursor, true);
  assert.equal(
    calls.slice(beforeControl).filter((call) => call.method === 'thread/resume').length,
    1,
  );
  controlFixtureStatus = 'notLoaded';
  controlFixtureWrongId = true;
  await assert.rejects(desktop.refreshHistory('inside-catalog', undefined, true), {
    status: 409,
    code: 'HOST_THREAD_TARGET_CHANGED',
  });
  assert.equal(desktop.history('inside-catalog', true).runtime.canControl, false);
  controlFixtureWrongId = false;
  controlFixtureWrongCwd = true;
  await assert.rejects(desktop.refreshHistory('inside-catalog', undefined, true), {
    status: 409,
    code: 'HOST_THREAD_TARGET_CHANGED',
  });
  assert.equal(desktop.history('inside-catalog', true).runtime.canControl, false);
  controlFixtureWrongCwd = false;
  assert.equal(
    (await desktop.refreshHistory('inside-catalog', undefined, true)).runtime.canControl,
    true,
  );
  desktop.close();
  assert.equal(desktop.history('inside-catalog', true).runtime.canControl, false);
  console.log(
    'Shared WS framing, connection isolation, immutable receipts, unknown no-replay, dual catalogs, legacy-to-paginated migration and stale-read/live-stop fencing passed.',
  );
} finally {
  first.close();
  second.close();
  broker?.close();
  desktop?.close();
  await session?.close();
  for (const socket of connections) socket.destroy();
  await new Promise((done) => server.close(done));
  await rm(directory, { recursive: true, force: true });
}
