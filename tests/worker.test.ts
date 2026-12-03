import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index';
import type { Env } from '../worker/types';
import { createFakeD1, sqliteAvailable, type FakeD1 } from './d1shim';

const skip = sqliteAvailable ? false : 'node:sqlite is not available in this Node version';
const BASE = 'http://localhost:8787';
const REAL = 'https://trainer.example.workers.dev';
const NOW = Date.now();

/** An environment as on the developer's computer: the sign-in for development is on. */
function env(db?: unknown, extra: Partial<Env> = {}): Env {
  return {
    ASSETS: { fetch: async (request: Request) => new Response(`asset ${new URL(request.url).pathname}`) },
    DB: db as Env['DB'],
    ALLOW_DEV_AUTH: 'true',
    DEV_AUTH_EMAIL: 'dev@example.com',
    ...extra,
  } as Env;
}

const get = (path: string, e: Env, base = BASE) => worker.fetch(new Request(base + path), e);
const post = (path: string, body: unknown, e: Env, headers: Record<string, string> = {}) =>
  worker.fetch(
    new Request(BASE + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE, 'sec-fetch-site': 'same-origin', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    e,
  );

const json = async (response: Response) => (await response.json()) as Record<string, any>;

const word = (id: string) => ({
  id, word: 'achieve', translationRu: 'достигать', nextReviewAt: NOW, createdAt: NOW - 1000, updatedAt: NOW - 1000,
});
const push = (changes: unknown[]) => ({ deviceId: 'device-aaaaaaaa', changes });

test('pages of the website are not touched by the Worker', async () => {
  const response = await get('/grammar', env());
  assert.equal(await response.text(), 'asset /grammar');
});

test('every /api/ address needs a sign-in; without settings the door stays closed', async () => {
  const closed = await get('/api/me', env(undefined, { ALLOW_DEV_AUTH: undefined }), REAL);
  assert.equal(closed.status, 500);
  assert.equal((await json(closed)).error.code, 'not_configured');

  const noToken = await get('/api/me', env(undefined, { ALLOW_DEV_AUTH: undefined, TEAM_DOMAIN: 'https://t.cloudflareaccess.com', POLICY_AUD: 'a'.repeat(40), ALLOWED_EMAILS: 'me@example.com' }), REAL);
  assert.equal(noToken.status, 401);
  assert.equal(noToken.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys((await json(noToken)).error).sort(), ['code', 'message']);
});

test('the real site never trusts the developer sign-in, even if it is switched on by mistake', async () => {
  const response = await get('/api/me', env(undefined, { TEAM_DOMAIN: 'https://t.cloudflareaccess.com', POLICY_AUD: 'a'.repeat(40), ALLOWED_EMAILS: 'me@example.com' }), REAL);
  assert.equal(response.status, 401);
});

test('without a sign-in the database is not touched at all', { skip }, async () => {
  const db = createFakeD1();
  const e = env(db, { ALLOW_DEV_AUTH: undefined, TEAM_DOMAIN: 'https://t.cloudflareaccess.com', POLICY_AUD: 'a'.repeat(40), ALLOWED_EMAILS: 'me@example.com' });
  const response = await worker.fetch(
    new Request(`${REAL}/api/sync/push`, { method: 'POST', headers: { 'content-type': 'application/json', origin: REAL, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify(push([])) }),
    e,
  );
  assert.equal(response.status, 401);
  assert.equal(db.executed, 0);
});

test('/api/me tells who is signed in', async () => {
  const response = await get('/api/me', env());
  assert.equal(response.status, 200);
  assert.deepEqual(await json(response), { email: 'dev@example.com', source: 'dev' });
});

test('/api/health reports the database state without revealing anything about it', { skip }, async () => {
  assert.equal((await json(await get('/api/health', env()))).database, 'not_configured');
  assert.equal((await json(await get('/api/health', env(createFakeD1())))).database, 'ok');
  assert.equal((await json(await get('/api/health', env(createFakeD1({ migrate: false }))))).database, 'not_ready'); // tables not created yet
  const broken = { prepare: () => { throw new Error('secret database detail'); } };
  const body = await get('/api/health', env(broken));
  assert.equal((await json(body)).database, 'unavailable');
  assert.ok(!JSON.stringify(await json(await get('/api/health', env(broken)))).includes('secret'));
});

test('unknown addresses are 404, wrong methods are 405', async () => {
  assert.equal((await get('/api/nothing', env())).status, 404);
  const wrong = await post('/api/health', {}, env());
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'GET');
  const wrongSync = await get('/api/sync/push', env(createFakeD1()));
  assert.equal(wrongSync.status, 405);
});

test('sync addresses answer 503 until the database is connected', async () => {
  const response = await post('/api/sync/push', push([]), env());
  assert.equal(response.status, 503);
  assert.equal((await json(response)).error.code, 'database_not_configured');
  assert.equal((await get('/api/sync/pull', env())).status, 503);
});

test('a record pushed through the Worker can be pulled again, and the user is created on the first visit', { skip }, async () => {
  const db = createFakeD1();
  const e = env(db);
  const pushed = await post('/api/sync/push', push([{ entity: 'vocabulary', data: word('voc-1') }]), e);
  assert.equal(pushed.status, 200);
  const body = await json(pushed);
  assert.deepEqual(body.results, [{ entity: 'vocabulary', id: 'voc-1', status: 'applied' }]);
  assert.equal(body.cursor, 1);

  const pulled = await json(await get('/api/sync/pull?since=0&limit=10', e));
  assert.equal(pulled.changes.length, 1);
  assert.equal(pulled.changes[0].data.word, 'achieve');
  assert.equal((db.raw.prepare('SELECT email FROM users').get() as { email: string }).email, 'dev@example.com');

  const again = await json(await post('/api/sync/push', push([{ entity: 'vocabulary', data: word('voc-1') }]), e));
  assert.equal(again.results[0].status, 'ignored');
});

test('requests that do not come from the website itself, or are not JSON, are refused', { skip }, async () => {
  const e = env(createFakeD1());
  assert.equal((await post('/api/sync/push', push([]), e, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post('/api/sync/push', push([]), e, { origin: 'https://evil.example.com' })).status, 403);
  assert.equal((await post('/api/sync/push', push([]), e, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post('/api/sync/push', 'not json', e)).status, 400);
});

test('bodies that are too big, and pushes with too many records, are refused', { skip }, async () => {
  const e = env(createFakeD1());
  assert.equal((await post('/api/sync/push', 'x'.repeat(300 * 1024), e)).status, 413);
  const many = Array.from({ length: 16 }, (_, i) => ({ entity: 'vocabulary', data: word(`voc-${i}`) }));
  const response = await post('/api/sync/push', push(many), e);
  assert.equal(response.status, 413);
  assert.equal((await json(response)).error.code, 'too_many_changes');
});

test('pull checks its parameters', { skip }, async () => {
  const e = env(createFakeD1());
  for (const query of ['since=abc', 'since=-1', 'since=1.5', 'limit=0', 'limit=x']) {
    assert.equal((await get(`/api/sync/pull?${query}`, e)).status, 400, query);
  }
  assert.equal((await get('/api/sync/pull', e)).status, 200);
});

test('a blocked user gets 403', { skip }, async () => {
  const db = createFakeD1();
  const e = env(db);
  await get('/api/sync/pull', e); // creates the user
  db.raw.exec("UPDATE users SET status = 'blocked'");
  const response = await get('/api/sync/pull', e);
  assert.equal(response.status, 403);
  assert.equal((await json(response)).error.code, 'user_blocked');
});

test('an unexpected failure gives a plain 500 without any internal details', { skip }, async () => {
  const broken = { prepare: () => { throw new Error('secret database detail'); } };
  const response = await get('/api/sync/pull', env(broken));
  assert.equal(response.status, 500);
  const text = await response.text();
  assert.ok(!text.includes('secret'));
  assert.equal(JSON.parse(text).error.code, 'server_error');
});
