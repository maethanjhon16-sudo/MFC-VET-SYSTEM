import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchResilient } from './resilientFetch.js';

test('GET retries a transient network failure and succeeds on the next attempt', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) throw new TypeError('Temporary network failure');
    return new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const response = await fetchResilient('/api/example', { method: 'GET' }, 'GET');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('GET retries a transient server response', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return calls === 1
      ? new Response('temporary failure', { status: 503 })
      : new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const response = await fetchResilient('/api/example-503', { method: 'GET' }, 'GET');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('write requests are not retried after a network failure', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new TypeError('Temporary network failure');
  };

  try {
    await assert.rejects(
      fetchResilient('/api/example', { method: 'POST' }, 'POST'),
      /may have succeeded/,
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('overlapping reads to the same endpoint share one fetch', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let finishFetch;
  globalThis.fetch = () => {
    calls += 1;
    return new Promise((resolve) => { finishFetch = resolve; });
  };

  try {
    const first = fetchResilient('/api/shared', { method: 'GET' }, 'GET');
    const second = fetchResilient('/api/shared', { method: 'GET' }, 'GET');
    assert.equal(calls, 1);
    finishFetch(new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } }));
    const responses = await Promise.all([first, second]);
    assert.deepEqual(await responses[0].json(), { ok: true });
    assert.deepEqual(await responses[1].json(), { ok: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
