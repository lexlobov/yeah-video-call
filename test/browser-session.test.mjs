import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureBrowserSession } from '../public/browser-session.js';

const response = status => ({ status, ok: status >= 200 && status < 300 });
test('existing cookie is checked without creating a new session', async () => {
  const calls = []; await ensureBrowserSession({ locks: null, fetcher: async (path, options) => { calls.push({ path, options }); return response(200); } });
  assert.equal(calls.length, 1); assert.equal(calls[0].path, '/session'); assert.equal(calls[0].options.credentials, 'same-origin'); assert.equal(calls[0].options.cache, 'no-store');
});
test('first visit creates cookie and verifies it with a second request', async () => {
  const methods = []; const statuses = [401, 200, 200];
  await ensureBrowserSession({ locks: null, fetcher: async (_, options) => { methods.push(options.method || 'GET'); return response(statuses.shift()); } });
  assert.deepEqual(methods, ['GET', 'POST', 'GET']);
});
test('blocked cookies produce a clear error instead of entering with a duplicate identity', async () => {
  const statuses = [401, 200, 401]; await assert.rejects(ensureBrowserSession({ locks: null, fetcher: async () => response(statuses.shift()) }), { code: 'COOKIES_DISABLED' });
});
for (const statuses of [[500], [401, 403], [401, 200, 503]]) {
  test(`session service failure is propagated: ${statuses.join('/')}`, async () => {
    const next = [...statuses]; await assert.rejects(ensureBrowserSession({ locks: null, fetcher: async () => response(next.shift()) })); assert.equal(next.length, 0);
  });
}
test('two fresh tabs serialize cookie initialization and create only one session', async () => {
  let queue = Promise.resolve(), initialized = false, created = 0;
  const locks = { request: (name, options, action) => { assert.equal(name, 'yeah-browser-session'); const next = queue.then(action); queue = next.catch(() => {}); return next; } };
  const fetcher = async (_, options) => { await Promise.resolve(); if (options.method === 'POST') { created++; initialized = true; return response(200); } return response(initialized ? 200 : 401); };
  await Promise.all([ensureBrowserSession({ locks, fetcher }), ensureBrowserSession({ locks, fetcher })]); assert.equal(created, 1);
});
test('abort signal is forwarded to lock and HTTP requests', async () => {
  const controller = new AbortController(); let locked = false;
  const locks = { request: async (_, options, action) => { assert.equal(options.signal, controller.signal); locked = true; return action(); } };
  await ensureBrowserSession({ locks, signal: controller.signal, fetcher: async (_, options) => { assert.equal(options.signal, controller.signal); return response(200); } }); assert.equal(locked, true);
});
