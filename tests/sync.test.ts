import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeD1, sqliteAvailable, type FakeD1 } from './d1shim';
import { BadRequestError, MAX_CHANGES_PER_PUSH, MAX_PULL_LIMIT, pull, push } from '../worker/sync';
import { ENTITIES, logStatement, upsertStatement, validate } from '../worker/entities';
import { getOrCreateUser, UserBlockedError } from '../worker/users';

const skip = sqliteAvailable ? false : 'node:sqlite is not available in this Node version';
const NOW = 1_800_000_000_000;
const DEVICE = 'device-aaaaaaaa';

type Json = Record<string, unknown>;

const attempt = (id: string, o: Json = {}): Json => ({
  id, exerciseId: 'psc-001', topicId: 'present_simple_vs_continuous', type: 'multiple_choice', correct: true,
  userAnswer: 'a', suggestedCorrection: 'a', timeSpentMs: 1200, source: 'grammar_lab', createdAt: NOW - 10_000, ...o,
});
const mistake = (id: string, o: Json = {}): Json => ({
  id, exerciseId: 'art-001', topicId: 'articles', category: 'articles', userAnswer: 'a', suggestedCorrection: 'an',
  attempts: 1, status: 'active', nextReviewAt: NOW + 86_400_000, createdAt: NOW - 10_000, updatedAt: NOW - 10_000, ...o,
});
const word = (id: string, o: Json = {}): Json => ({
  id, word: 'achieve', translationRu: 'достигать', exampleEn: 'She achieved her goal.', theme: 'academic', difficulty: 'B1',
  nextReviewAt: NOW - 1000, createdAt: NOW - 10_000, updatedAt: NOW - 10_000, ...o,
});
const settings = (o: Json = {}): Json => ({ theme: 'dark', interfaceLanguage: 'en', updatedAt: NOW - 10_000, ...o });

const change = (entity: string, data: Json) => ({ entity, data });

async function setup(options: Parameters<typeof createFakeD1>[0] = {}) {
  const db = createFakeD1(options);
  const user = await getOrCreateUser(db, { email: 'owner@example.com', sub: 'sub-1' }, NOW);
  const other = await getOrCreateUser(db, { email: 'second@example.com', sub: 'sub-2' }, NOW);
  return { db, user, other };
}

const send = (db: FakeD1, user: { id: string }, changes: unknown[], deviceId = DEVICE, now = NOW) => push(db, user, { deviceId, changes }, now);
const count = (db: FakeD1, sql: string, ...args: (string | number)[]) =>
  Number((db.raw.prepare(sql).get(...args) as { n: number }).n);
const row = (db: FakeD1, sql: string, ...args: (string | number)[]) => ({ ...(db.raw.prepare(sql).get(...args) as Json) });
const statuses = (r: { results: { status: string }[] }) => r.results.map((x) => x.status);

// ── users ──────────────────────────────────────────────────────────────────────

test('the first sign-in creates the user, later ones find the same one', { skip }, async () => {
  const db = createFakeD1();
  const first = await getOrCreateUser(db, { email: 'Owner@Example.com', sub: 'sub-1' }, NOW);
  const again = await getOrCreateUser(db, { email: 'owner@example.com', sub: null }, NOW + 1000);
  assert.equal(first.id, again.id);
  assert.equal(count(db, 'SELECT count(*) AS n FROM users'), 1);
  assert.equal(row(db, 'SELECT email, access_sub FROM users').email, 'owner@example.com');
  assert.equal(row(db, 'SELECT access_sub FROM users').access_sub, 'sub-1');
});

test('two requests arriving together on the first visit create one user', { skip }, async () => {
  const db = createFakeD1();
  const [a, b] = await Promise.all([
    getOrCreateUser(db, { email: 'owner@example.com', sub: null }, NOW),
    getOrCreateUser(db, { email: 'owner@example.com', sub: null }, NOW),
  ]);
  assert.equal(a.id, b.id);
  assert.equal(count(db, 'SELECT count(*) AS n FROM users'), 1);
});

test('a blocked user is refused', { skip }, async () => {
  const db = createFakeD1();
  await getOrCreateUser(db, { email: 'owner@example.com', sub: null }, NOW);
  db.raw.exec("UPDATE users SET status = 'blocked'");
  await assert.rejects(getOrCreateUser(db, { email: 'owner@example.com', sub: null }, NOW + 1), UserBlockedError);
});

// ── attempts ───────────────────────────────────────────────────────────────────

test('an answer is stored once, however often it is sent', { skip }, async () => {
  const { db, user } = await setup();
  const first = await send(db, user, [change('attempt', attempt('att-1'))]);
  assert.deepEqual(first.results, [{ entity: 'attempt', id: 'att-1', status: 'applied' }]);
  const second = await send(db, user, [change('attempt', attempt('att-1'))]);
  assert.deepEqual(second.results, [{ entity: 'attempt', id: 'att-1', status: 'ignored', reason: 'duplicate' }]);
  assert.equal(count(db, 'SELECT count(*) AS n FROM attempts'), 1);
  assert.equal(count(db, "SELECT count(*) AS n FROM sync_log WHERE entity = 'attempt'"), 1);
  assert.equal(count(db, 'SELECT count(*) AS n FROM sync_conflicts'), 0);
});

test('"my answer may be correct": a newer change of the result is applied, an older one is not', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, [change('attempt', attempt('att-1', { correct: false }))]);
  const newer = await send(db, user, [change('attempt', attempt('att-1', { correct: true, updatedAt: NOW - 5000 }))]);
  assert.equal(newer.results[0].status, 'applied');
  assert.equal(row(db, "SELECT correct, version FROM attempts WHERE id = 'att-1'").correct, 1);
  assert.equal(row(db, "SELECT version FROM attempts WHERE id = 'att-1'").version, 2);

  const older = await send(db, user, [change('attempt', attempt('att-1', { correct: false, updatedAt: NOW - 7000 }))]);
  assert.equal(older.results[0].status, 'ignored');
  assert.equal(older.results[0].reason, 'older');
  assert.equal((older.results[0].current as Json).correct, true); // the newer version is sent back
  assert.equal(row(db, "SELECT correct FROM attempts WHERE id = 'att-1'").correct, 1);
  assert.equal(count(db, 'SELECT count(*) AS n FROM sync_conflicts'), 1); // the stale change is kept, not lost
});

test('an answer cannot be rewritten later, only its result can change', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, [change('attempt', attempt('att-1', { userAnswer: 'original' }))]);
  const result = await send(db, user, [change('attempt', attempt('att-1', { userAnswer: 'edited', updatedAt: NOW }))]);
  assert.equal(result.results[0].status, 'ignored');
  assert.equal(row(db, "SELECT user_answer FROM attempts WHERE id = 'att-1'").user_answer, 'original');
});

// ── settings ───────────────────────────────────────────────────────────────────

test('settings: stored, changed by a newer version, not by an older one', { skip }, async () => {
  const { db, user } = await setup();
  assert.equal((await send(db, user, [change('settings', settings())])).results[0].status, 'applied');
  const stored = row(db, 'SELECT theme, interface_language, daily_goal_minutes, target_ielts_score, current_level FROM user_settings');
  assert.deepEqual(stored, { theme: 'dark', interface_language: 'en', daily_goal_minutes: 20, target_ielts_score: 6, current_level: 'not_assessed' });

  assert.equal((await send(db, user, [change('settings', settings({ theme: 'light', updatedAt: NOW - 1000 }))])).results[0].status, 'applied');
  const stale = await send(db, user, [change('settings', settings({ theme: 'system', updatedAt: NOW - 8000 }))]);
  assert.equal(stale.results[0].status, 'ignored');
  assert.equal(row(db, 'SELECT theme FROM user_settings').theme, 'light');
  assert.equal(count(db, 'SELECT count(*) AS n FROM user_settings'), 1);
});

test('settings with a wrong value are refused and nothing is stored', { skip }, async () => {
  const { db, user } = await setup();
  for (const bad of [{ theme: 'pink' }, { interfaceLanguage: 'de' }, { dailyGoalMinutes: 0 }, { targetIeltsScore: 12 }, { currentLevel: 'C2' }, { updatedAt: undefined }]) {
    const r = await send(db, user, [change('settings', settings(bad))]);
    assert.equal(r.results[0].status, 'invalid', JSON.stringify(bad));
  }
  assert.equal(count(db, 'SELECT count(*) AS n FROM user_settings'), 0);
});

// ── mistakes ───────────────────────────────────────────────────────────────────

test('one open mistake per exercise: a second one is refused and the first is sent back', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, [change('mistake', mistake('mis-1'))]);
  const second = await send(db, user, [change('mistake', mistake('mis-2'))]);
  assert.equal(second.results[0].status, 'conflict');
  assert.equal(second.results[0].reason, 'duplicate_open_mistake');
  assert.equal((second.results[0].current as Json).id, 'mis-1');
  assert.equal(count(db, 'SELECT count(*) AS n FROM mistakes'), 1);
  assert.equal(count(db, 'SELECT count(*) AS n FROM sync_conflicts'), 1);
});

test('two new open mistakes for one exercise in the same request: the first wins', { skip }, async () => {
  const { db, user } = await setup();
  const r = await send(db, user, [change('mistake', mistake('mis-1')), change('mistake', mistake('mis-2'))]);
  assert.deepEqual(statuses(r), ['applied', 'conflict']);
});

test('an archived or deleted mistake does not block a new one', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, [change('mistake', mistake('mis-1', { status: 'archived' }))]);
  assert.equal((await send(db, user, [change('mistake', mistake('mis-2'))])).results[0].status, 'applied');
  // delete the open one (soft delete), then a new one is allowed
  assert.equal((await send(db, user, [change('mistake', mistake('mis-2', { deletedAt: NOW - 500, updatedAt: NOW - 500 }))])).results[0].status, 'applied');
  assert.equal((await send(db, user, [change('mistake', mistake('mis-3'))])).results[0].status, 'applied');
});

test('a mistake changes by the newer version; closing it frees the exercise only when archived', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, [change('mistake', mistake('mis-1'))]);
  const closed = await send(db, user, [change('mistake', mistake('mis-1', { status: 'understood', updatedAt: NOW - 100 }))]);
  assert.equal(closed.results[0].status, 'applied');
  assert.equal(row(db, "SELECT status, version FROM mistakes WHERE id = 'mis-1'").status, 'understood');
  // "understood" is still open: another mistake for the same exercise is refused
  assert.equal((await send(db, user, [change('mistake', mistake('mis-2'))])).results[0].status, 'conflict');
});

test('a deleted mistake is announced to other devices as a deletion', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, [change('mistake', mistake('mis-1'))]);
  await send(db, user, [change('mistake', mistake('mis-1', { deletedAt: NOW - 100, updatedAt: NOW - 100 }))]);
  const result = await pull(db, user, { since: 0, limit: 50 });
  assert.equal(result.changes.length, 1); // two changes of one record are sent once, in the newest state
  assert.equal(result.changes[0].op, 'delete');
  assert.equal(result.changes[0].data.deletedAt, NOW - 100);
});

// ── vocabulary ─────────────────────────────────────────────────────────────────

test('words: stored with defaults, a missing theme is allowed, a wrong value is refused', { skip }, async () => {
  const { db, user } = await setup();
  const r = await send(db, user, [
    change('vocabulary', word('voc-1', { theme: undefined })),
    change('vocabulary', word('voc-2', { difficulty: 'C2' })),
    change('vocabulary', word('voc-3', { stage: 9 })),
    change('vocabulary', word('voc-4', { word: '' })),
  ]);
  assert.deepEqual(statuses(r), ['applied', 'invalid', 'invalid', 'invalid']);
  assert.equal(row(db, "SELECT theme, stage, review_status, topic_id FROM vocabulary_words WHERE id = 'voc-1'").stage, 0);
  assert.equal(row(db, "SELECT theme FROM vocabulary_words WHERE id = 'voc-1'").theme, null);
});

test('words of two users can have the same id, and neither changes the other', { skip }, async () => {
  const { db, user, other } = await setup();
  await send(db, user, [change('vocabulary', word('v-001', { translationRu: 'моё слово' }))]);
  await send(db, other, [change('vocabulary', word('v-001', { translationRu: 'чужое слово', updatedAt: NOW }))]);
  assert.equal(count(db, 'SELECT count(*) AS n FROM vocabulary_words'), 2);
  assert.equal(row(db, 'SELECT translation_ru FROM vocabulary_words WHERE user_id = ?', user.id).translation_ru, 'моё слово');
});

// ── checking of the request ────────────────────────────────────────────────────

test('bad records are reported one by one; the good ones in the same request are still stored', { skip }, async () => {
  const { db, user } = await setup();
  const r = await send(db, user, [
    change('attempt', attempt('att-1')),
    { entity: 'secrets', data: {} },
    change('attempt', attempt('bad id with spaces')),
    change('attempt', attempt('att-2', { userAnswer: 'x'.repeat(4001) })),
    change('attempt', attempt('att-3', { correct: 'yes' })),
    change('attempt', attempt('att-4', { source: 'hacker' })),
    { entity: 'attempt', data: 'not an object' },
    change('attempt', attempt('att-5')),
  ]);
  assert.deepEqual(statuses(r), ['applied', 'invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'applied']);
  assert.equal(r.results[1].reason, 'unknown_entity');
  assert.equal(count(db, 'SELECT count(*) AS n FROM attempts'), 2);
});

test('a user id in the data is ignored: records always belong to the signed-in user', { skip }, async () => {
  const { db, user, other } = await setup();
  await send(db, user, [change('attempt', attempt('att-1', { userId: other.id, user_id: other.id }))]);
  assert.equal(count(db, 'SELECT count(*) AS n FROM attempts WHERE user_id = ?', other.id), 0);
  assert.equal(count(db, 'SELECT count(*) AS n FROM attempts WHERE user_id = ?', user.id), 1);
});

test('the same id sent by another user creates that user\'s own record and leaves the first untouched', { skip }, async () => {
  const { db, user, other } = await setup();
  await send(db, user, [change('attempt', attempt('att-1', { userAnswer: 'mine' }))]);
  const r = await send(db, other, [change('attempt', attempt('att-1', { userAnswer: 'theirs', updatedAt: NOW }))]);
  assert.equal(r.results[0].status, 'applied');
  assert.equal(row(db, 'SELECT user_answer FROM attempts WHERE user_id = ?', user.id).user_answer, 'mine');
  const pulled = await pull(db, other, { since: 0, limit: 50 });
  assert.deepEqual(pulled.changes.map((c) => c.data.userAnswer), ['theirs']);
});

test('a time far in the future is pulled back, so a wrong clock cannot win every conflict', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, [change('vocabulary', word('voc-1', { updatedAt: NOW + 365 * 86_400_000, createdAt: NOW + 365 * 86_400_000 }))]);
  const stored = row(db, "SELECT created_at, updated_at FROM vocabulary_words WHERE id = 'voc-1'");
  assert.equal(stored.updated_at, NOW + 5 * 60_000);
  assert.equal(stored.created_at, NOW + 5 * 60_000);
});

test('the request itself is checked', { skip }, async () => {
  const { db, user } = await setup();
  const rejected = async (body: unknown, status: number, code: string) => {
    await assert.rejects(push(db, user, body, NOW), (e: unknown) => e instanceof BadRequestError && e.status === status && e.code === code);
  };
  await rejected(null, 400, 'invalid_request');
  await rejected([], 400, 'invalid_request');
  await rejected({ changes: [change('attempt', attempt('a'))] }, 400, 'invalid_request'); // no deviceId
  await rejected({ deviceId: 'short', changes: [change('attempt', attempt('a'))] }, 400, 'invalid_request');
  await rejected({ deviceId: DEVICE, changes: [] }, 400, 'invalid_request');
  await rejected({ deviceId: DEVICE, changes: 'x' }, 400, 'invalid_request');
  await rejected({ deviceId: DEVICE, changes: Array.from({ length: MAX_CHANGES_PER_PUSH + 1 }, (_, i) => change('attempt', attempt(`att-${i}`))) }, 413, 'too_many_changes');
  assert.equal(count(db, 'SELECT count(*) AS n FROM attempts'), 0);
});

test('changes to the same record inside one request are taken in order', { skip }, async () => {
  const { db, user } = await setup();
  const r = await send(db, user, [
    change('vocabulary', word('voc-1', { translationRu: 'новый', updatedAt: NOW - 100 })),
    change('vocabulary', word('voc-1', { translationRu: 'старый', updatedAt: NOW - 500 })),
  ]);
  assert.deepEqual(statuses(r), ['applied', 'ignored']);
  assert.equal(row(db, "SELECT translation_ru FROM vocabulary_words WHERE id = 'voc-1'").translation_ru, 'новый');
});

test('the device is remembered, once', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, [change('attempt', attempt('att-1'))]);
  await send(db, user, [change('attempt', attempt('att-2'))], DEVICE, NOW + 5000);
  assert.equal(count(db, 'SELECT count(*) AS n FROM devices'), 1);
  assert.equal(row(db, 'SELECT last_push_at FROM devices').last_push_at, NOW + 5000);
});

// ── pull ───────────────────────────────────────────────────────────────────────

test('push answers with a cursor, and pull starts from it', { skip }, async () => {
  const { db, user } = await setup();
  const first = await send(db, user, [change('attempt', attempt('att-1')), change('attempt', attempt('att-2'))]);
  assert.equal(first.cursor, 2);
  const second = await send(db, user, [change('attempt', attempt('att-3'))]);
  assert.equal(second.cursor, 3);
  const fromStart = await pull(db, user, { since: 0, limit: 50 });
  assert.deepEqual(fromStart.changes.map((c) => c.data.id), ['att-1', 'att-2', 'att-3']);
  assert.equal(fromStart.cursor, 3);
  assert.equal(fromStart.hasMore, false);
  const fromCursor = await pull(db, user, { since: first.cursor, limit: 50 });
  assert.deepEqual(fromCursor.changes.map((c) => c.data.id), ['att-3']);
  const nothing = await pull(db, user, { since: 3, limit: 50 });
  assert.deepEqual(nothing, { changes: [], cursor: 3, hasMore: false });
});

test('pull in pages: nothing is skipped and nothing repeats', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, Array.from({ length: 5 }, (_, i) => change('attempt', attempt(`att-${i}`))));
  const seen: unknown[] = [];
  let since = 0;
  for (let page = 0; page < 10; page++) {
    const r = await pull(db, user, { since, limit: 2 });
    seen.push(...r.changes.map((c) => c.data.id));
    since = r.cursor;
    if (!r.hasMore) break;
  }
  assert.deepEqual(seen, ['att-0', 'att-1', 'att-2', 'att-3', 'att-4']);
});

test('a page limit that is too large is cut down', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, Array.from({ length: 5 }, (_, i) => change('attempt', attempt(`att-${i}`))));
  const calls: number[] = [];
  const original = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    const s = original(sql);
    if (sql.includes('FROM sync_log WHERE user_id = ? AND seq > ?')) {
      const bind = s.bind.bind(s);
      s.bind = (...values: unknown[]) => {
        calls.push(Number(values[2]));
        return bind(...values);
      };
    }
    return s;
  };
  await pull(db, user, { since: 0, limit: 100000 });
  await pull(db, user, { since: 0, limit: 0 });
  assert.deepEqual(calls, [MAX_PULL_LIMIT, 1]); // too small becomes 1
});

test('a user pulls only their own changes', { skip }, async () => {
  const { db, user, other } = await setup();
  await send(db, user, [change('attempt', attempt('att-1')), change('vocabulary', word('voc-1'))]);
  await send(db, other, [change('attempt', attempt('att-9'))]);
  assert.deepEqual((await pull(db, user, { since: 0, limit: 50 })).changes.map((c) => c.data.id), ['att-1', 'voc-1']);
  assert.deepEqual((await pull(db, other, { since: 0, limit: 50 })).changes.map((c) => c.data.id), ['att-9']);
});

test('pull skips kinds of records it does not know yet, but still moves the cursor', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, [change('attempt', attempt('att-1'))]);
  db.raw.prepare("INSERT INTO sync_log (user_id, entity, entity_id, op, at) VALUES (?, 'session', 's-1', 'upsert', ?)").run(user.id, NOW);
  const r = await pull(db, user, { since: 0, limit: 50 });
  assert.deepEqual(r.changes.map((c) => c.data.id), ['att-1']);
  assert.equal(r.cursor, 2);
});

test('settings travel the same way and keep their own shape', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, [change('settings', settings({ targetIeltsScore: 6.5 }))]);
  const r = await pull(db, user, { since: 0, limit: 50 });
  assert.equal(r.changes[0].entity, 'settings');
  assert.equal(r.changes[0].data.targetIeltsScore, 6.5);
  assert.equal(r.changes[0].data.id, 'settings');
});

// ── when the database refuses something ────────────────────────────────────────

test('if two devices race for the same open mistake, only that change fails and the rest is kept', { skip }, async () => {
  let raced = false;
  const { db, user } = await setup({
    beforeBatch: (raw) => {
      if (raced) return;
      raced = true; // another device wrote an open mistake after we had looked, and before we write
      raw.prepare(
        "INSERT INTO mistakes (user_id, id, exercise_id, topic_id, category, next_review_at, created_at, updated_at) SELECT id, 'mis-racer', 'art-001', 'articles', 'articles', 1, ?, ? FROM users WHERE email = 'owner@example.com'",
      ).run(NOW, NOW);
    },
  });
  const r = await send(db, user, [change('mistake', mistake('mis-1')), change('vocabulary', word('voc-1')), change('attempt', attempt('att-1'))]);
  assert.deepEqual(statuses(r), ['conflict', 'applied', 'applied']);
  assert.equal(r.results[0].reason, 'duplicate_open_mistake');
  assert.equal((r.results[0].current as Json).id, 'mis-racer');
  assert.equal(count(db, 'SELECT count(*) AS n FROM mistakes'), 1);
  assert.equal(count(db, 'SELECT count(*) AS n FROM vocabulary_words'), 1);
  assert.equal(count(db, 'SELECT count(*) AS n FROM attempts'), 1);
});

test('nothing is half-written: a failed batch leaves no log line without its record', { skip }, async () => {
  const { db, user } = await setup();
  await send(db, user, [change('attempt', attempt('att-1')), change('vocabulary', word('voc-1')), change('mistake', mistake('mis-1'))]);
  assert.equal(count(db, 'SELECT count(*) AS n FROM sync_log'), 3);
  for (const entity of ['attempt', 'vocabulary', 'mistake']) {
    const table = entity === 'attempt' ? 'attempts' : entity === 'vocabulary' ? 'vocabulary_words' : 'mistakes';
    assert.equal(count(db, `SELECT count(*) AS n FROM sync_log l WHERE entity = '${entity}' AND NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.user_id = l.user_id AND t.id = l.entity_id)`), 0);
  }
});

const mixed = () =>
  Array.from({ length: MAX_CHANGES_PER_PUSH }, (_, i) =>
    i % 3 === 0 ? change('attempt', attempt(`att-${i}`)) : i % 3 === 1 ? change('vocabulary', word(`voc-${i}`)) : change('mistake', mistake(`mis-${i}`, { exerciseId: `ex-${i}` })),
  );

test('a full request stays under the limit of 50 database statements per invocation', { skip }, async () => {
  const { db, user } = await setup();
  const before = db.executed;
  const r = await send(db, user, mixed());
  assert.ok(statuses(r).every((s) => s === 'applied'));
  assert.ok(db.executed - before <= 50, `used ${db.executed - before} statements`);

  const pullBefore = db.executed;
  await pull(db, user, { since: 0, limit: MAX_PULL_LIMIT });
  assert.ok(db.executed - pullBefore <= 10);
});

test('even when the database refuses the first attempt, the request stays under 50 statements; the rest is answered "retry"', { skip }, async () => {
  let raced = false;
  const { db, user } = await setup({
    beforeBatch: (raw) => {
      if (raced) return;
      raced = true;
      raw.prepare(
        "INSERT INTO mistakes (user_id, id, exercise_id, topic_id, category, next_review_at, created_at, updated_at) SELECT id, 'mis-racer', 'ex-14', 'articles', 'articles', 1, ?, ? FROM users WHERE email = 'owner@example.com'",
      ).run(NOW, NOW);
    },
  });
  const before = db.executed;
  const r = await send(db, user, mixed());
  assert.ok(db.executed - before <= 50, `used ${db.executed - before} statements`);
  assert.ok(r.results.every((x) => ['applied', 'conflict', 'retry'].includes(x.status)), 'nothing is wrongly called invalid');
  assert.ok(r.results.some((x) => x.status === 'retry'), 'what did not fit is asked to be sent again');
  // every record reported as applied is really there; every "retry" is not
  for (const x of r.results) {
    const table = x.entity === 'attempt' ? 'attempts' : x.entity === 'vocabulary' ? 'vocabulary_words' : 'mistakes';
    const there = count(db, `SELECT count(*) AS n FROM ${table} WHERE id = ?`, x.id) > 0;
    if (x.status === 'applied') assert.ok(there, `${x.id} was reported as applied`);
    if (x.status === 'retry') assert.ok(!there, `${x.id} was reported as retry`);
  }
});

test('at the level of the database itself an older version never overwrites a newer one and leaves no log line', { skip }, async () => {
  const { db, user } = await setup();
  const def = ENTITIES.vocabulary;
  const write = async (translationRu: string, updatedAt: number) => {
    const checked = validate(def, word('voc-1', { translationRu, updatedAt }), NOW);
    if (!checked.ok) throw new Error(checked.reason);
    return db.batch([
      upsertStatement(db, def, user.id, 'voc-1', checked.row, DEVICE),
      logStatement(db, def, user.id, 'voc-1', 'upsert', NOW, DEVICE),
    ]);
  };

  const first = await write('первый', NOW - 1000);
  assert.deepEqual(first.map((r) => r.meta.changes), [1, 1]);
  const newer = await write('второй', NOW - 500);
  assert.deepEqual(newer.map((r) => r.meta.changes), [1, 1]);
  const older = await write('старый', NOW - 900);
  assert.deepEqual(older.map((r) => r.meta.changes), [0, 0]); // nothing written, nothing logged
  const same = await write('второй', NOW - 500);
  assert.deepEqual(same.map((r) => r.meta.changes), [0, 0]); // the same version again: nothing
  assert.equal(row(db, "SELECT translation_ru, version FROM vocabulary_words WHERE id = 'voc-1'").translation_ru, 'второй');
  assert.equal(count(db, 'SELECT count(*) AS n FROM sync_log'), 2);
});
