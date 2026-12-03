import type { D1Database } from './types';

export interface UserRow {
  id: string;
  email: string;
  status: 'active' | 'blocked';
  access_sub: string | null;
  last_seen_at: number | null;
}

export class UserBlockedError extends Error {
  constructor() {
    super('user_blocked');
    this.name = 'UserBlockedError';
  }
}

/** Not written to the database more often than this: a page makes many requests. */
const TOUCH_EVERY_MS = 10 * 60 * 1000;

/**
 * The user for a verified sign-in. The e-mail comes from the checked Cloudflare pass, never from the browser.
 * The first sign-in creates the user; a blocked user is refused.
 */
export async function getOrCreateUser(
  db: D1Database,
  identity: { email: string; sub: string | null },
  now: number,
): Promise<UserRow> {
  const email = identity.email.trim().toLowerCase();
  const find = () =>
    db.prepare('SELECT id, email, status, access_sub, last_seen_at FROM users WHERE email = ?').bind(email).first<UserRow>();

  let user = await find();
  if (!user) {
    // two requests may arrive together on the very first visit: the second insert is simply ignored
    await db
      .prepare('INSERT OR IGNORE INTO users (id, email, access_sub, status, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), email, identity.sub, 'active', now, now)
      .run();
    user = await find();
    if (!user) throw new Error('user_not_created');
  }
  if (user.status === 'blocked') throw new UserBlockedError();

  const needsSub = identity.sub !== null && user.access_sub === null;
  const stale = user.last_seen_at === null || now - user.last_seen_at > TOUCH_EVERY_MS;
  if (needsSub || stale) {
    await db
      .prepare('UPDATE users SET last_seen_at = ?, access_sub = COALESCE(access_sub, ?) WHERE id = ?')
      .bind(now, identity.sub, user.id)
      .run();
  }
  return user;
}
