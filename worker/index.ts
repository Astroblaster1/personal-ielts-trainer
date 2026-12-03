import { authenticate, type AuthErrorCode } from './auth';
import { checkRequestOrigin, errorResponse, jsonResponse, readJsonBody } from './security';
import { BadRequestError, DEFAULT_PULL_LIMIT, pull, push } from './sync';
import type { Env } from './types';
import { getOrCreateUser, UserBlockedError } from './users';

const AUTH_MESSAGES: Record<AuthErrorCode, string> = {
  not_configured: 'The server is not configured yet.',
  missing_token: 'Sign-in is required.',
  invalid_token: 'The sign-in is not valid. Reload the page and sign in again.',
  keys_unavailable: 'Sign-in cannot be checked right now. Try again in a minute.',
  email_not_allowed: 'This account is not allowed to use the site.',
};

/** Largest request body that is accepted (a push is at most 25 records). */
const MAX_BODY_BYTES = 256 * 1024;

/** Is the database reachable and set up? Says nothing about its contents. */
async function databaseStatus(env: Env): Promise<'ok' | 'not_ready' | 'unavailable' | 'not_configured'> {
  if (!env.DB) return 'not_configured';
  try {
    await env.DB.prepare('SELECT 1 FROM users LIMIT 1').first();
    return 'ok';
  } catch (error) {
    return error instanceof Error && /no such table/i.test(error.message) ? 'not_ready' : 'unavailable';
  }
}

const notAllowed = (allow: string) => errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow });

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  // 1. who is it? every /api/ address needs a valid sign-in; there is no public part
  const auth = await authenticate(request, env);
  if (!auth.ok) {
    console.error('auth_failed', auth.code);
    return errorResponse(auth.status, auth.code, AUTH_MESSAGES[auth.code]);
  }

  // 2. did the request come from our own page?
  const origin = checkRequestOrigin(request);
  if (!origin.ok) {
    console.error('request_rejected', origin.code);
    return errorResponse(origin.code === 'bad_content_type' ? 415 : 403, origin.code, 'The request was rejected.');
  }

  const method = request.method.toUpperCase();
  switch (url.pathname) {
    case '/api/health':
      if (method !== 'GET') return notAllowed('GET');
      return jsonResponse({ ok: true, time: Date.now(), database: await databaseStatus(env) });

    case '/api/me':
      if (method !== 'GET') return notAllowed('GET');
      return jsonResponse({ email: auth.email, source: auth.source });

    case '/api/sync/push':
    case '/api/sync/pull': {
      const isPush = url.pathname === '/api/sync/push';
      if (method !== (isPush ? 'POST' : 'GET')) return notAllowed(isPush ? 'POST' : 'GET');
      if (!env.DB) return errorResponse(503, 'database_not_configured', 'The database is not connected yet.');

      const now = Date.now();
      let user;
      try {
        user = await getOrCreateUser(env.DB, { email: auth.email, sub: auth.sub }, now);
      } catch (error) {
        if (error instanceof UserBlockedError) return errorResponse(403, 'user_blocked', 'This account is blocked.');
        throw error;
      }

      try {
        if (isPush) {
          const body = await readJsonBody(request, MAX_BODY_BYTES);
          if (!body.ok) return errorResponse(body.status, body.code, 'The request body is not acceptable.');
          return jsonResponse(await push(env.DB, user, body.value, now));
        }
        const since = Number(url.searchParams.get('since') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? String(DEFAULT_PULL_LIMIT));
        if (!Number.isInteger(since) || since < 0 || !Number.isInteger(limit) || limit < 1) {
          return errorResponse(400, 'invalid_request', 'since and limit must be whole numbers.');
        }
        return jsonResponse(await pull(env.DB, user, { since, limit }));
      } catch (error) {
        if (error instanceof BadRequestError) return errorResponse(error.status, error.code, error.message);
        throw error;
      }
    }

    default:
      return errorResponse(404, 'not_found', 'Not found.');
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // the website itself is served from the built files; only /api/ is handled here
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await handleApi(request, env, url);
    } catch (error) {
      console.error('api_error', error instanceof Error ? error.name : 'unknown');
      return errorResponse(500, 'server_error', 'Something went wrong.');
    }
  },
};
