// Run with Node 22.18+. Everything is in memory; nothing reaches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import worker from '../src/index.ts';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const notes = new Map();
  const mail = [];
  const env = {
    AUTH_COOKIE_SECRET: 'local-only',
    EMAIL: { send: async (m) => mail.push(m) },
    NOTES: {
      get: async (id) => notes.get(id) ?? null,
      put: async (id, text) => void notes.set(id, text),
      delete: async (id) => void notes.delete(id),
    },
    DB: {
      prepare: (sql) => ({
        bind: (...args) => ({
          first: async () => db.prepare(sql).get(...args) ?? null,
          all: async () => ({ results: db.prepare(sql).all(...args) }),
          run: async () => ({ meta: db.prepare(sql).run(...args) }),
        }),
      }),
    },
  };
  const send = (path, body, cookie = '') => {
    const text = body && JSON.stringify(body);
    const headers = { Cookie: cookie, ...(text && { 'Content-Length': String(Buffer.byteLength(text)) }) };
    return worker.fetch(new Request('https://local.invalid' + path, { method: text ? 'POST' : 'GET', headers, body: text }), env);
  };
  const signIn = async (email = 'me@example.com') => {
    assert.equal((await send('/auth/request', { email })).status, 200);
    const code = JSON.stringify(mail.pop()).match(/\b\d{6}\b/)[0];
    const res = await send('/auth/verify', { email, code });
    assert.equal(res.status, 200);
    return res.headers.get('Set-Cookie').split(';')[0];
  };
  return { db, env, notes, send, signIn };
}

test('an expired paste leaves the saved list at once', async () => {
  const f = fixture();
  const cookie = await f.signIn();
  const { id } = await (await f.send('/api/create', { text: 'short-lived', ttl: '1h' }, cookie)).json();
  const list = async () => (await (await f.send('/api/pastes', null, cookie)).json()).pastes.map((p) => p.id);
  assert.deepEqual(await list(), [id]);
  f.db.prepare('UPDATE pastes SET expires_at = ?').run(new Date(Date.now() - 1000).toISOString());
  assert.deepEqual(await list(), []);
});

test('shared links stop working at expiresAt even when the write is delayed', async (t) => {
  const f = fixture();
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) + 900 });
  let deadline = Infinity;
  // KV starts a relative TTL when it receives the write, in whole seconds.
  f.env.NOTES.put = async (id, text, { expiration, expirationTtl }) => {
    t.mock.timers.tick(200);
    deadline = expiration ?? Math.floor(Date.now() / 1000) + expirationTtl;
    f.notes.set(id, text);
  };
  f.env.NOTES.get = async (id) => Date.now() >= deadline * 1000 ? null : f.notes.get(id) ?? null;

  const { id, expiresAt } = await (await f.send('/api/create', { text: 'short-lived', ttl: '1h' })).json();
  const statuses = async () => [(await f.send('/' + id)).status, (await f.send('/raw/' + id)).status];
  t.mock.timers.setTime(Date.parse(expiresAt) - 1);
  assert.deepEqual(await statuses(), [200, 200]);
  t.mock.timers.tick(1);
  assert.deepEqual(await statuses(), [404, 404]);
});

test('the size limit counts the text, not its JSON form', async () => {
  const f = fixture();
  assert.equal((await f.send('/api/create', { text: '"\n'.repeat(50000) })).status, 201);
  assert.equal((await f.send('/api/create', { text: 'a'.repeat(100001) })).status, 413);
});

test('a paste whose ID starts with "api" opens', async () => {
  const f = fixture();
  const id = 'api' + 'x'.repeat(19);
  f.notes.set(id, 'hello');
  assert.equal((await f.send('/' + id)).status, 200);
  assert.equal((await f.send('/api/nothing')).status, 404);
});

test('every page defines its --tt- variables before the external stylesheet', async () => {
  const f = fixture();
  const id = 'note' + 'x'.repeat(18);
  f.notes.set(id, 'hello');
  for (const path of ['/', '/about', '/privacy', '/' + id, '/missing']) {
    const html = await (await f.send(path)).text();
    const ext = html.indexOf('https://congtam.net/assets/tamta-tokens.css');
    assert.ok(ext > 0, `${path} links tamta-tokens.css`);
    const root = [...html.slice(0, ext).matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => m[1]).join('');
    const defined = new Set([...root.matchAll(/(--tt-[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    const used = new Set([...html.matchAll(/var\(\s*(--tt-[a-z0-9-]+)\s*\)/g)].map((m) => m[1]));
    assert.ok(used.size > 0, `${path} uses --tt- variables`);
    assert.deepEqual([...used].filter((v) => !defined.has(v)), [], `${path} missing tokens`);
  }
});

test('a late save cannot replace the share link for a newer note', async () => {
  const f = fixture();
  const html = await (await f.send('/')).text();
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m => m[1].includes('form.onsubmit'))[1];
  const nodes = {
    form: { querySelector: () => null }, text: {}, clear: {}, error: {},
    result: { replaceChildren(a) { this.link = a.href; } },
  };
  const document = { getElementById: id => nodes[id], createElement: () => ({}) };
  let address = '/';
  const history = { replaceState: (_, title, path) => { address = path; } };
  const delay = Promise.withResolvers();
  const fetch = async (path, { body }) => {
    const payload = JSON.parse(body);
    const response = await f.send(path, payload);
    if (payload.text === 'first draft') await delay.promise;
    return response;
  };
  runInNewContext(script, { document, history, window: {}, fetch });
  const save = text => {
    nodes.text.value = text;
    return nodes.form.onsubmit({ preventDefault() {} });
  };
  const first = save('first draft');
  nodes.clear.onclick();
  await save('team update');
  delay.resolve();
  await first;

  const path = new URL(nodes.result.link).pathname;
  assert.equal(await (await f.send('/raw' + path)).text(), 'team update', 'the displayed link must open the latest save');
  assert.equal(address, path);
  nodes.clear.onclick();
  assert.equal(address, '/');
});
test('visits to a paste count traffic without recording its link', async () => {
  const f = fixture();
  const id = 'note' + 'x'.repeat(18);
  const paths = [];
  f.notes.set(id, 'hello');
  f.env.TRAFFIC = { writeDataPoint: (point) => paths.push(point.blobs[0]) };
  for (const path of ['/' + id, '/raw/' + id, '/about']) await f.send(path);
  assert.deepEqual(paths, ['/:id', '/raw/:id', '/about']);
});
