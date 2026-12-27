import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RuntimeSession } from '../packages/codex-adapter/dist/runtime-session.js';

// Read-boundary fixture: real workspace merge and runtime event projection,
// external catalog responses only. No executor, model or user conversations.
test('shared sidebar reconciles recency, states, pages and delayed reads', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'shared-sidebar-'));
  const session = new RuntimeSession({
    directory,
    root: directory,
    name: 'Fixture',
    mode: 'shared-runtime',
  });
  const runtime = session.runtime;
  runtime.ready = true;
  const calls = [];
  let rows = [],
    next = null,
    intercept;
  runtime.call = async (method, params) => {
    calls.push({ method, params });
    if (method === 'project/list') return { data: [], nextCursor: null };
    assert.equal(method, 'thread/list', 'Catalog refresh must never resume or start execution');
    if (params.archived) return { data: [], nextCursor: null };
    const result = { data: structuredClone(rows), nextCursor: next };
    if (intercept) {
      const callback = intercept;
      intercept = undefined;
      await callback();
    }
    return result;
  };
  const row = (id, updatedAt, type, extra = {}) => ({
    id,
    updatedAt,
    name: id,
    cwd: directory,
    status: { type },
    ...extra,
  });
  const state = (page, id) => page.threads.find((thread) => thread.id === id).state;
  const ids = (page) => page.threads.map((thread) => thread.id);
  try {
    rows = [row('old', 10, 'active'), row('idle', 9, 'idle')];
    await session.workspace();
    rows = [
      row('host', 30, 'active'),
      row('old', 20, 'idle'),
      row('old', 10, 'active'),
      row('idle', 9, 'systemError'),
    ];
    let page = await session.workspace();
    assert.deepEqual(ids(page), ['host', 'old', 'idle']);
    assert.equal(state(page, 'host'), 'running');
    assert.equal(state(page, 'old'), 'idle', 'Older duplicate cannot restore stale running state');
    assert.equal(state(page, 'idle'), 'failed');
    assert.equal(
      session.loaded.has('host'),
      false,
      'Metadata does not establish a loaded subscription',
    );
    assert(
      !JSON.stringify(page).includes('sharedCatalogUpdatedAt'),
      'Internal ordering state stays off the wire',
    );

    rows = [
      row('host', 31, 'active', { status: { type: 'active', activeFlags: ['waitingOnApproval'] } }),
    ];
    next = 'next-active';
    page = await session.workspace();
    assert.equal(state(page, 'host'), 'waiting-for-approval');
    const cursor = page.nextThreadCursor;
    rows = [row('earlier', 1, 'notLoaded'), row('old', 5, 'active')];
    next = null;
    page = await session.workspace(undefined, cursor);
    assert.deepEqual(ids(page), ['host', 'old', 'idle', 'earlier']);
    assert.equal(state(page, 'old'), 'idle');
    assert.equal(state(page, 'earlier'), 'unknown');

    rows = [row('host', 32, 'active')];
    intercept = () =>
      session.event('thread/status/changed', { threadId: 'host', status: { type: 'idle' } });
    page = await session.workspace();
    assert.equal(state(page, 'host'), 'idle', 'Later execution event wins over in-flight catalog');

    rows = [row('host', 33, 'active')];
    let release, entered;
    const pending = new Promise((resolve) => {
      entered = resolve;
    });
    intercept = async () => {
      entered();
      await new Promise((resolve) => {
        release = resolve;
      });
    };
    const older = session.workspace();
    await pending;
    rows = [row('host', 34, 'systemError')];
    await session.workspace();
    release();
    page = await older;
    assert.equal(
      state(page, 'host'),
      'failed',
      'Delayed catalog read cannot replace a newer response',
    );
    rows = [row('host', 35, 'notLoaded')];
    page = await session.workspace();
    assert.equal(state(page, 'host'), 'unknown');
    assert.equal(session.loaded.has('host'), false);
    assert(calls.every((call) => ['project/list', 'thread/list'].includes(call.method)));
  } finally {
    session.close();
    await rm(directory, { recursive: true, force: true });
  }
});
