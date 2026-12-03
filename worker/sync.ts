// Synchronisation: a device PUSHES the changes it made and PULLS the changes made elsewhere.
//
// Rules (see docs/DATABASE.md, section "Правила синхронизации"):
//  * the same change sent twice is applied once;
//  * a change to an existing record is applied only if it is NEWER (last write wins);
//  * a stale change is not applied, but it is kept in sync_conflicts and the newer version is sent back;
//  * there is one open mistake per exercise: a second one is refused and the existing one is sent back;
//  * every applied change adds a line to sync_log, which is what other devices read.

import type { D1Database, D1PreparedStatement, D1Result } from './types';
import {
  ENTITIES,
  isEntityName,
  logStatement,
  sameContent,
  selectByIds,
  toClient,
  upsertStatement,
  validate,
  type EntityDef,
  type Row,
} from './entities';

export const MAX_CHANGES_PER_PUSH = 15; // two statements per change: keeps one request under the limit of D1 queries per invocation
/** Cloudflare's free plan allows 50 queries per invocation; every statement counts, so stop at 45 and ask for a retry. */
export const MAX_QUERIES_PER_REQUEST = 45;
export const DEFAULT_PULL_LIMIT = 50;
export const MAX_PULL_LIMIT = 80; // one id per bound parameter, and D1 allows 100

export class BadRequestError extends Error {
  readonly code: string;
  readonly status: 400 | 413;
  constructor(code: string, message: string, status: 400 | 413 = 400) {
    super(message);
    this.name = 'BadRequestError';
    this.code = code;
    this.status = status;
  }
}

/** retry: nothing is wrong with the record, it was not processed this time: send it again. */
export type PushStatus = 'applied' | 'ignored' | 'conflict' | 'invalid' | 'retry';

export interface PushResult {
  entity: string;
  id: string;
  status: PushStatus;
  reason?: string;
  /** The version that is in the cloud now (sent when the change was not applied because of it). */
  current?: Record<string, unknown>;
}

export interface PushResponse {
  results: PushResult[];
  /** The newest line of the change log: a device that has just pushed may start pulling from here. */
  cursor: number;
}

export interface PullChange {
  seq: number;
  entity: string;
  op: 'upsert' | 'delete';
  data: Record<string, unknown>;
}

export interface PullResponse {
  changes: PullChange[];
  cursor: number;
  hasMore: boolean;
}

type Db = Record<string, unknown>;
const DEVICE_ID = /^[A-Za-z0-9._:-]{8,64}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOpenMistake(row: Db): boolean {
  return row.status !== 'archived' && (row.deleted_at === null || row.deleted_at === undefined);
}

interface Planned {
  index: number;
  def: EntityDef;
  id: string;
  row: Row;
  deleted: boolean;
}

interface Candidate {
  planned: Planned;
  upsert: D1PreparedStatement;
  log: D1PreparedStatement;
  logIndex: number;
}

function decide(def: EntityDef, current: Db | undefined, row: Row): { apply: boolean; reason?: 'duplicate' | 'older'; conflict?: boolean } {
  if (!current) return { apply: true };
  const newer = Number(row.updated_at) > Number(current.updated_at);
  if (def.name === 'attempt') {
    const differs = Number(row.correct) !== Number(current.correct);
    if (newer && differs) return { apply: true };
    return { apply: false, reason: differs ? 'older' : 'duplicate', conflict: differs };
  }
  if (newer) return { apply: true };
  const same = sameContent(def, current, row);
  return { apply: false, reason: same ? 'duplicate' : 'older', conflict: !same };
}

export async function push(db: D1Database, user: { id: string }, body: unknown, now: number): Promise<PushResponse> {
  if (!isObject(body)) throw new BadRequestError('invalid_request', 'The request must be a JSON object.');
  const deviceId = body.deviceId;
  if (typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId)) throw new BadRequestError('invalid_request', 'deviceId is missing or malformed.');
  const changes = body.changes;
  if (!Array.isArray(changes) || changes.length === 0) throw new BadRequestError('invalid_request', 'changes must be a non-empty list.');
  if (changes.length > MAX_CHANGES_PER_PUSH) {
    throw new BadRequestError('too_many_changes', `At most ${MAX_CHANGES_PER_PUSH} changes per request.`, 413);
  }

  const results: PushResult[] = new Array(changes.length);

  // 1. check every change on its own: one bad record must not block the others
  const planned: Planned[] = [];
  changes.forEach((raw, index) => {
    if (!isObject(raw) || !isEntityName(raw.entity)) {
      const label = isObject(raw) && typeof raw.entity === 'string' ? raw.entity.slice(0, 30) : '';
      results[index] = { entity: label, id: '', status: 'invalid', reason: 'unknown_entity' };
      return;
    }
    const def = ENTITIES[raw.entity];
    const checked = validate(def, raw.data, now);
    if (!checked.ok) {
      const id = isObject(raw.data) && typeof raw.data.id === 'string' ? raw.data.id.slice(0, 64) : '';
      results[index] = { entity: def.name, id, status: 'invalid', reason: checked.reason };
      return;
    }
    planned.push({ index, def, id: checked.id, row: checked.row, deleted: checked.row.deleted_at !== undefined && checked.row.deleted_at !== null });
  });

  // 2. what the cloud already has for these records (a few reads, not one per change)
  let queries = 0;
  const existing = new Map<string, Db>();
  for (const def of Object.values(ENTITIES)) {
    const items = planned.filter((p) => p.def === def);
    if (items.length === 0) continue;
    const ids = [...new Set(items.map((p) => p.id))];
    queries += 1;
    const found = await selectByIds(db, def, user.id, ids).all<Db>();
    for (const row of found.results) existing.set(`${def.name}:${def.hasId ? String(row.id) : 'settings'}`, row);
  }

  const openByExercise = new Map<string, Db>();
  const mistakes = planned.filter((p) => p.def.name === 'mistake');
  if (mistakes.length > 0) {
    const exerciseIds = [...new Set(mistakes.map((p) => String(p.row.exercise_id)))];
    queries += 1;
    const found = await db
      .prepare(
        `SELECT * FROM mistakes WHERE user_id = ? AND status <> 'archived' AND deleted_at IS NULL AND exercise_id IN (${exerciseIds
          .map(() => '?')
          .join(', ')})`,
      )
      .bind(user.id, ...exerciseIds)
      .all<Db>();
    for (const row of found.results) openByExercise.set(String(row.exercise_id), row);
  }

  // 3. decide change by change
  const candidates: Candidate[] = [];
  const conflictStatements: D1PreparedStatement[] = [];
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        'INSERT INTO devices (user_id, id, first_seen_at, last_seen_at, last_push_at) VALUES (?, ?, ?, ?, ?) ' +
          'ON CONFLICT (user_id, id) DO UPDATE SET last_seen_at = excluded.last_seen_at, last_push_at = excluded.last_push_at',
      )
      .bind(user.id, deviceId, now, now, now),
  ];

  const recordConflict = (p: Planned, current: Db, side: 'incoming') => {
    const payload = toClient(p.def, { id: p.id, version: 0, ...p.row });
    conflictStatements.push(
      db
        .prepare(
          'INSERT INTO sync_conflicts (id, user_id, entity, entity_id, detected_at, losing_side, losing_payload, losing_updated_at, winning_updated_at, device_id) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(crypto.randomUUID(), user.id, p.def.name, p.id, now, side, JSON.stringify(payload), Number(p.row.updated_at), Number(current.updated_at ?? 0), deviceId),
    );
  };

  for (const p of planned) {
    const key = `${p.def.name}:${p.id}`;
    const current = existing.get(key);
    const label = { entity: p.def.name, id: p.id };

    if (p.def.name === 'mistake' && isOpenMistake(p.row)) {
      const owner = openByExercise.get(String(p.row.exercise_id));
      if (owner && String(owner.id) !== p.id) {
        results[p.index] = { ...label, status: 'conflict', reason: 'duplicate_open_mistake', current: toClient(p.def, owner) };
        recordConflict(p, owner, 'incoming');
        continue;
      }
    }

    const decision = decide(p.def, current, p.row);
    if (!decision.apply) {
      results[p.index] = {
        ...label,
        status: 'ignored',
        reason: decision.reason,
        ...(decision.reason === 'older' && current ? { current: toClient(p.def, current) } : {}),
      };
      if (decision.conflict && current) recordConflict(p, current, 'incoming');
      continue;
    }

    const upsert = upsertStatement(db, p.def, user.id, p.id, p.row, deviceId);
    const log = logStatement(db, p.def, user.id, p.id, p.deleted ? 'delete' : 'upsert', now, deviceId);
    statements.push(upsert);
    const logIndex = statements.length;
    statements.push(log);
    candidates.push({ planned: p, upsert, log, logIndex });

    // later changes in the same request see this one
    existing.set(key, { ...(current ?? {}), ...p.row, id: p.id });
    if (p.def.name === 'mistake') {
      const exercise = String(p.row.exercise_id);
      if (isOpenMistake(p.row)) openByExercise.set(exercise, { ...p.row, id: p.id });
      else if (String(openByExercise.get(exercise)?.id) === p.id) openByExercise.delete(exercise);
    }
  }
  statements.push(...conflictStatements);

  // 4. write everything in one atomic batch; if the database refuses something, retry change by change
  let batch: D1Result[] | null = null;
  queries += statements.length;
  try {
    batch = await db.batch(statements);
  } catch (error) {
    console.error('sync_batch_failed', error instanceof Error ? error.name : 'unknown');
  }

  if (batch) {
    for (const c of candidates) {
      const changed = Number(batch[c.logIndex]?.meta?.changes ?? 0) > 0;
      results[c.planned.index] = changed
        ? { entity: c.planned.def.name, id: c.planned.id, status: 'applied' }
        : { entity: c.planned.def.name, id: c.planned.id, status: 'ignored', reason: 'older' };
    }
  } else {
    for (const c of candidates) {
      const label = { entity: c.planned.def.name, id: c.planned.id };
      if (queries + 3 > MAX_QUERIES_PER_REQUEST) {
        results[c.planned.index] = { ...label, status: 'retry', reason: 'too_many_queries' }; // the next push will do it
        continue;
      }
      queries += 2;
      try {
        const one = await db.batch([c.upsert, c.log]);
        results[c.planned.index] = Number(one[1]?.meta?.changes ?? 0) > 0 ? { ...label, status: 'applied' } : { ...label, status: 'ignored', reason: 'older' };
      } catch (error) {
        if (c.planned.def.name === 'mistake' && error instanceof Error && /UNIQUE/i.test(error.message)) {
          queries += 1;
          const owner = await db
            .prepare("SELECT * FROM mistakes WHERE user_id = ? AND exercise_id = ? AND status <> 'archived' AND deleted_at IS NULL LIMIT 1")
            .bind(user.id, String(c.planned.row.exercise_id))
            .first<Db>();
          results[c.planned.index] = { ...label, status: 'conflict', reason: 'duplicate_open_mistake', ...(owner ? { current: toClient(c.planned.def, owner) } : {}) };
        } else {
          console.error('sync_change_failed', error instanceof Error ? error.name : 'unknown');
          results[c.planned.index] = { ...label, status: 'retry', reason: 'database_error' };
        }
      }
    }
    if (queries + 1 + conflictStatements.length < MAX_QUERIES_PER_REQUEST) {
      try {
        await db.batch([statements[0], ...conflictStatements]);
      } catch {
        // the device record and the conflict notes are best effort here
      }
    }
  }

  const last = await db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_log WHERE user_id = ?').bind(user.id).first<{ seq: number }>();
  return { results, cursor: Number(last?.seq ?? 0) };
}

interface LogRow {
  seq: number;
  entity: string;
  entity_id: string;
}

export async function pull(db: D1Database, user: { id: string }, params: { since: number; limit: number }): Promise<PullResponse> {
  const since = Number.isInteger(params.since) && params.since >= 0 ? params.since : 0;
  const limit = Number.isInteger(params.limit) ? Math.min(MAX_PULL_LIMIT, Math.max(1, params.limit)) : DEFAULT_PULL_LIMIT;

  const log = await db
    .prepare('SELECT seq, entity, entity_id FROM sync_log WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?')
    .bind(user.id, since, limit)
    .all<LogRow>();
  const lines = log.results;
  if (lines.length === 0) return { changes: [], cursor: since, hasMore: false };

  // a record changed several times is sent once, with its newest state
  const latest = new Map<string, LogRow>();
  for (const line of lines) latest.set(`${line.entity}:${line.entity_id}`, line);

  const rows = new Map<string, Db>();
  for (const def of Object.values(ENTITIES)) {
    const ids = [...latest.values()].filter((l) => l.entity === def.name).map((l) => l.entity_id);
    if (ids.length === 0) continue;
    const found = await selectByIds(db, def, user.id, ids).all<Db>();
    for (const row of found.results) rows.set(`${def.name}:${def.hasId ? String(row.id) : 'settings'}`, row);
  }

  const changes: PullChange[] = [];
  for (const line of [...latest.values()].sort((a, b) => a.seq - b.seq)) {
    if (!isEntityName(line.entity)) continue; // a kind of record this version does not know yet
    const def = ENTITIES[line.entity];
    const row = rows.get(`${line.entity}:${line.entity_id}`);
    if (!row) continue;
    const deleted = row.deleted_at !== null && row.deleted_at !== undefined;
    changes.push({ seq: Number(line.seq), entity: def.name, op: deleted ? 'delete' : 'upsert', data: toClient(def, row) });
  }
  return { changes, cursor: Number(lines[lines.length - 1].seq), hasMore: lines.length === limit };
}
