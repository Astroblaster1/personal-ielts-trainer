// What the synchronisation API accepts: for every kind of record the allowed fields, the checks that mirror
// the database rules (see migrations/0001_initial_schema.sql), and the SQL that stores it.

import type { D1Database, D1PreparedStatement } from './types';

export type EntityName = 'settings' | 'attempt' | 'mistake' | 'vocabulary';

/** A time value from a device may be at most this far in the future (a wrong clock must not win every conflict). */
export const MAX_CLOCK_AHEAD_MS = 5 * 60 * 1000;

type Kind = 'text' | 'int' | 'bool' | 'real';

interface Field {
  /** Name in the JSON that the website sends and receives. */
  key: string;
  kind: Kind;
  required?: boolean;
  nullable?: boolean;
  /** text: shortest length; int and real: smallest value */
  min?: number;
  /** text: longest length; int and real: largest value */
  max?: number;
  oneOf?: readonly string[];
  /** used when the field is missing */
  fallback?: string | number | boolean | null;
  /** a point in time: pulled back to "now + 5 minutes" if it is later than that */
  time?: boolean;
}

export interface EntityDef {
  name: EntityName;
  table: string;
  /** false: one row per user (settings) */
  hasId: boolean;
  fields: Field[];
  /** keys that a later change may modify; the others are written once */
  updatable: string[] | null;
}

const LEVELS = ['not_assessed', 'A2', 'B1', 'B1+', 'B2', 'IELTS_5.5', 'IELTS_6.0', 'IELTS_6.5'] as const;
const DIFFICULTIES = ['A2', 'B1', 'B1+', 'B2', 'IELTS'] as const;
const THEMES = ['academic', 'education', 'work', 'technology', 'environment', 'health', 'society', 'culture', 'travel', 'other'] as const;
const CATEGORIES = ['verb_tenses', 'articles', 'prepositions', 'word_order', 'sentence_structure', 'vocabulary', 'spelling', 'other'] as const;

const ref64 = { kind: 'text', required: true, min: 1, max: 64 } as const;

export const ENTITIES: Record<EntityName, EntityDef> = {
  settings: {
    name: 'settings',
    table: 'user_settings',
    hasId: false,
    updatable: null,
    fields: [
      { key: 'theme', kind: 'text', oneOf: ['light', 'dark', 'system'], fallback: 'system' },
      { key: 'interfaceLanguage', kind: 'text', oneOf: ['ru', 'en'], fallback: 'ru' },
      { key: 'dailyGoalMinutes', kind: 'int', min: 1, max: 600, fallback: 20 },
      { key: 'targetIeltsScore', kind: 'real', min: 0, max: 9, fallback: 6 },
      { key: 'currentLevel', kind: 'text', oneOf: LEVELS, fallback: 'not_assessed' },
      { key: 'lastDiagnosticAt', kind: 'int', nullable: true, min: 0, fallback: null },
      { key: 'updatedAt', kind: 'int', required: true, min: 1, time: true },
    ],
  },
  attempt: {
    name: 'attempt',
    table: 'attempts',
    hasId: true,
    updatable: ['correct', 'updatedAt'], // only "my answer may be correct" changes an answer later
    fields: [
      { key: 'exerciseId', ...ref64 },
      { key: 'topicId', ...ref64 },
      { key: 'type', kind: 'text', required: true, oneOf: ['multiple_choice', 'fill_blank', 'find_error', 'write_sentence'] },
      { key: 'correct', kind: 'bool', required: true },
      { key: 'userAnswer', kind: 'text', max: 4000, fallback: '' },
      { key: 'suggestedCorrection', kind: 'text', max: 4000, fallback: '' },
      { key: 'timeSpentMs', kind: 'int', min: 0, max: 86_400_000, fallback: 0 },
      { key: 'source', kind: 'text', required: true, oneOf: ['daily_lesson', 'grammar_lab', 'mistake_retry', 'diagnostic'] },
      { key: 'createdAt', kind: 'int', required: true, min: 1, time: true },
      { key: 'updatedAt', kind: 'int', min: 1, time: true }, // defaults to createdAt
    ],
  },
  mistake: {
    name: 'mistake',
    table: 'mistakes',
    hasId: true,
    updatable: null,
    fields: [
      { key: 'exerciseId', ...ref64 },
      { key: 'topicId', ...ref64 },
      { key: 'category', kind: 'text', required: true, oneOf: CATEGORIES },
      { key: 'questionEn', kind: 'text', max: 2000, fallback: '' },
      { key: 'userAnswer', kind: 'text', max: 4000, fallback: '' },
      { key: 'suggestedCorrection', kind: 'text', max: 4000, fallback: '' },
      { key: 'explanationRu', kind: 'text', max: 4000, fallback: '' },
      { key: 'attempts', kind: 'int', min: 0, fallback: 1 },
      { key: 'status', kind: 'text', oneOf: ['active', 'understood', 'archived'], fallback: 'active' },
      { key: 'nextReviewAt', kind: 'int', required: true, min: 0 },
      { key: 'reviewIntervalDays', kind: 'int', min: 0, fallback: 1 },
      { key: 'createdAt', kind: 'int', required: true, min: 1, time: true },
      { key: 'updatedAt', kind: 'int', min: 1, time: true },
      { key: 'deletedAt', kind: 'int', nullable: true, min: 1, fallback: null, time: true },
    ],
  },
  vocabulary: {
    name: 'vocabulary',
    table: 'vocabulary_words',
    hasId: true,
    updatable: null,
    fields: [
      { key: 'word', kind: 'text', required: true, min: 1, max: 100 },
      { key: 'translationRu', kind: 'text', required: true, min: 1, max: 300 },
      { key: 'exampleEn', kind: 'text', max: 500, fallback: '' },
      { key: 'note', kind: 'text', nullable: true, max: 1000, fallback: null },
      { key: 'topicId', kind: 'text', min: 1, max: 64, fallback: 'sentence_structure' },
      { key: 'theme', kind: 'text', nullable: true, oneOf: THEMES, fallback: null },
      { key: 'difficulty', kind: 'text', oneOf: DIFFICULTIES, fallback: 'B1' },
      { key: 'stage', kind: 'int', min: 0, max: 5, fallback: 0 },
      { key: 'reviewStatus', kind: 'text', oneOf: ['new', 'learning', 'review', 'mastered'], fallback: 'new' },
      { key: 'correctCount', kind: 'int', min: 0, fallback: 0 },
      { key: 'incorrectCount', kind: 'int', min: 0, fallback: 0 },
      { key: 'nextReviewAt', kind: 'int', required: true, min: 0 },
      { key: 'createdAt', kind: 'int', required: true, min: 1, time: true },
      { key: 'updatedAt', kind: 'int', min: 1, time: true },
      { key: 'deletedAt', kind: 'int', nullable: true, min: 1, fallback: null, time: true },
    ],
  },
};

export function isEntityName(value: unknown): value is EntityName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ENTITIES, value);
}

export const snake = (key: string): string => key.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);

export type Row = Record<string, string | number | null>;

export type Validated = { ok: true; id: string; row: Row } | { ok: false; reason: string };

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Checks one record sent by a device. Fields that are not known are ignored, never stored. */
export function validate(def: EntityDef, raw: unknown, now: number): Validated {
  if (!isPlainObject(raw)) return { ok: false, reason: 'not_an_object' };

  let id = 'settings';
  if (def.hasId) {
    if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) return { ok: false, reason: 'bad_id' };
    id = raw.id;
  }

  const row: Row = {};
  for (const field of def.fields) {
    let value: unknown = raw[field.key];
    if (value === undefined && field.key === 'updatedAt') value = raw.createdAt; // records from before the cloud have no change time
    if (value === undefined) {
      if (field.required) return { ok: false, reason: `missing_${field.key}` };
      value = field.fallback ?? null;
    }
    if (value === null) {
      if (!field.nullable) return { ok: false, reason: `bad_${field.key}` };
      row[snake(field.key)] = null;
      continue;
    }

    switch (field.kind) {
      case 'text': {
        if (typeof value !== 'string') return { ok: false, reason: `bad_${field.key}` };
        if (value.length < (field.min ?? 0) || value.length > (field.max ?? 4000)) return { ok: false, reason: `bad_${field.key}` };
        if (field.oneOf && !field.oneOf.includes(value)) return { ok: false, reason: `bad_${field.key}` };
        row[snake(field.key)] = value;
        break;
      }
      case 'bool': {
        if (typeof value !== 'boolean') return { ok: false, reason: `bad_${field.key}` };
        row[snake(field.key)] = value ? 1 : 0;
        break;
      }
      case 'int':
      case 'real': {
        if (typeof value !== 'number' || !Number.isFinite(value)) return { ok: false, reason: `bad_${field.key}` };
        if (field.kind === 'int' && !Number.isInteger(value)) return { ok: false, reason: `bad_${field.key}` };
        if (value < (field.min ?? Number.MIN_SAFE_INTEGER) || value > (field.max ?? Number.MAX_SAFE_INTEGER)) {
          return { ok: false, reason: `bad_${field.key}` };
        }
        row[snake(field.key)] = field.time ? Math.min(value, now + MAX_CLOCK_AHEAD_MS) : value;
        break;
      }
    }
  }

  // a record that is deleted cannot also be the "open" one; nothing else to cross-check here
  return { ok: true, id, row };
}

/** The columns a later change may overwrite. */
function updatableColumns(def: EntityDef): string[] {
  if (def.updatable) return def.updatable.map(snake);
  return def.fields.map((f) => snake(f.key)).filter((c) => c !== 'created_at');
}

/**
 * Stores a record, or updates it only if the new version is NEWER (last write wins).
 * Sending the same record twice changes nothing the second time.
 */
export function upsertStatement(db: D1Database, def: EntityDef, userId: string, id: string, row: Row, deviceId: string): D1PreparedStatement {
  const columns = def.fields.map((f) => snake(f.key));
  const insertColumns = ['user_id', ...(def.hasId ? ['id'] : []), ...columns, 'device_id'];
  const values = [userId, ...(def.hasId ? [id] : []), ...columns.map((c) => row[c] ?? null), deviceId];
  const target = def.hasId ? '(user_id, id)' : '(user_id)';
  const sets = [...updatableColumns(def).map((c) => `${c} = excluded.${c}`), 'device_id = excluded.device_id', `version = ${def.table}.version + 1`];
  const sql =
    `INSERT INTO ${def.table} (${insertColumns.join(', ')}) VALUES (${insertColumns.map(() => '?').join(', ')}) ` +
    `ON CONFLICT ${target} DO UPDATE SET ${sets.join(', ')} WHERE excluded.updated_at > ${def.table}.updated_at`;
  return db.prepare(sql).bind(...values);
}

/** Adds a line to the change log, but only if the statement right before it really changed a row. */
export function logStatement(
  db: D1Database,
  def: EntityDef,
  userId: string,
  id: string,
  op: 'upsert' | 'delete',
  now: number,
  deviceId: string,
): D1PreparedStatement {
  return db
    .prepare('INSERT INTO sync_log (user_id, entity, entity_id, op, at, device_id) SELECT ?, ?, ?, ?, ?, ? WHERE changes() > 0')
    .bind(userId, def.name, id, op, now, deviceId);
}

export function selectByIds(db: D1Database, def: EntityDef, userId: string, ids: string[]): D1PreparedStatement {
  if (!def.hasId) return db.prepare(`SELECT * FROM ${def.table} WHERE user_id = ?`).bind(userId);
  return db.prepare(`SELECT * FROM ${def.table} WHERE user_id = ? AND id IN (${ids.map(() => '?').join(', ')})`).bind(userId, ...ids);
}

/** A row from the database in the shape the website uses. */
export function toClient(def: EntityDef, row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { id: def.hasId ? row.id : 'settings', version: row.version };
  for (const field of def.fields) {
    const value = row[snake(field.key)];
    out[field.key] = field.kind === 'bool' ? value === 1 || value === true : (value ?? null);
  }
  return out;
}

/** Do two versions of a record say the same thing (ignoring bookkeeping)? */
export function sameContent(def: EntityDef, existing: Record<string, unknown>, incoming: Row): boolean {
  return def.fields.every((f) => {
    const column = snake(f.key);
    if (column === 'updated_at') return true;
    return (existing[column] ?? null) === (incoming[column] ?? null);
  });
}
