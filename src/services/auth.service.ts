import { createHash, createHmac, randomBytes } from 'crypto';
import { FastifyReply } from 'fastify';
import type { EntityManager } from 'typeorm';
import { connectionSource } from '../config/db.config';
import { requireJwtSecret } from '../config/jwt-secret';
import logger from '../config/logger';

const LIFETIME_DAYS = 30;
// Two tabs, or a browser that missed the answer, may present a token that was just used. Later than this, it is a copy.
const GRACE_SECONDS = 60;
const SESSION_LOCK = 160901;

function cookieScope() {
  const domain = process.env.COOKIE_DOMAIN;
  return { path: '/', ...(domain ? { domain } : {}) };
}

export function setRefreshCookie(reply: FastifyReply, token: string): void {
  reply.setCookie('refresh_token', token, {
    ...cookieScope(),
    httpOnly: true,
    sameSite: 'lax',
    secure: (process.env.FRONTEND_URL ?? '').startsWith('https://'),
    maxAge: LIFETIME_DAYS * 24 * 60 * 60,
  });
}

export function clearRefreshCookie(reply: FastifyReply): void {
  reply.clearCookie('refresh_token', cookieScope());
}

const hashOf = (token: string) =>
  createHash('sha256').update(token).digest('hex');

// Derived, not drawn: two requests with the same token reach the same next one, with nothing to choose between.
function successorOf(token: string): string {
  const key = createHmac('sha256', requireJwtSecret())
    .update('refresh-successor')
    .digest();
  return createHmac('sha256', key).update(token).digest('hex');
}

interface StoredToken {
  id: number;
  userId: number;
  family: string | null;
  revoked: boolean;
  isExpired: boolean;
  isRecent: boolean;
}

// Ages are compared by the database: these columns have no time zone.
async function find(
  manager: EntityManager,
  token: string
): Promise<StoredToken | undefined> {
  const [row] = await manager.query(
    `SELECT id, "userId", family, revoked, "expiresAt" <= now() AS "isExpired",
            "createdAt" > now() - make_interval(secs => $2) AS "isRecent"
       FROM refresh_tokens WHERE "tokenHash" = $1`,
    [hashOf(token), GRACE_SECONDS]
  );
  return row;
}

async function store(
  manager: EntityManager,
  token: string,
  userId: number,
  family: string
): Promise<void> {
  await manager.query(
    `INSERT INTO refresh_tokens ("tokenHash", "userId", family, "expiresAt")
     VALUES ($1, $2, $3, now() + make_interval(days => $4))`,
    [hashOf(token), userId, family, LIFETIME_DAYS]
  );
}

const revoke = (manager: EntityManager, id: number, family: string | null) =>
  manager.query(
    `UPDATE refresh_tokens SET revoked = true WHERE (id = $1 OR family = $2) AND NOT revoked`,
    [id, family]
  );

const lock = (manager: EntityManager, userId: number) =>
  manager.query('SELECT pg_advisory_xact_lock($1, $2)', [SESSION_LOCK, userId]);

/** Runs alone among everything that changes this person's sessions, with the token as it is once the turn comes. */
function withToken<T>(
  token: string,
  run: (manager: EntityManager, stored: StoredToken) => Promise<T>
): Promise<T | null> {
  return connectionSource.transaction(async (manager) => {
    const seen = await find(manager, token);
    if (!seen) return null;
    await lock(manager, seen.userId);
    const stored = await find(manager, token);
    return stored ? run(manager, stored) : null;
  });
}

const newToken = () => randomBytes(32).toString('hex');

export async function issueRefreshToken(userId: number): Promise<string> {
  const token = newToken();
  await store(connectionSource.manager, token, userId, newToken());
  return token;
}

/** Trades a refresh token for the next one. Null when it opens nothing any more. */
export function rotateRefreshToken(
  presented: string
): Promise<{ userId: number; newToken: string } | null> {
  return withToken(presented, async (manager, stored) => {
    const { id, userId } = stored;
    if (stored.isExpired) return null;

    let token = successorOf(presented);
    if (!stored.revoked) {
      await revoke(manager, id, null);
      await store(manager, token, userId, stored.family ?? newToken());
      return { userId, newToken: token };
    }

    let next = await find(manager, token);
    if (next && !next.isRecent) {
      await revoke(manager, next.id, next.family);
      logger.warn({ userId }, 'refresh_reuse_detected');
      return null;
    }
    while (next?.revoked) {
      token = successorOf(token);
      next = await find(manager, token);
    }
    return next ? { userId, newToken: token } : null;
  });
}

/** Ends the session this token belongs to, whichever of its tokens is presented. */
export async function revokeRefreshToken(token: string): Promise<void> {
  await withToken(token, (manager, { id, family }) =>
    revoke(manager, id, family)
  );
}

/** Ends every session of a person. */
export async function revokeAllForUser(
  manager: EntityManager,
  userId: number
): Promise<void> {
  await lock(manager, userId);
  await manager.query(
    `UPDATE refresh_tokens SET revoked = true WHERE "userId" = $1 AND NOT revoked`,
    [userId]
  );
}

/** Whether this token, or the one it was just traded for, keeps a live session of this person. */
export async function ownsSession(
  manager: EntityManager,
  token: string | undefined,
  userId: number
): Promise<boolean> {
  if (!token) return false;
  const [row] = await manager.query(
    `SELECT 1 FROM refresh_tokens mine JOIN refresh_tokens live ON live.family = mine.family
      WHERE mine."tokenHash" = $1 AND mine."userId" = $2 AND NOT live.revoked AND live."expiresAt" > now() LIMIT 1`,
    [hashOf(token), userId]
  );
  return !!row;
}

/** Expired a day ago or more, so a token refused today can still be told from one that never existed. */
export async function deleteExpiredSessions(): Promise<void> {
  await connectionSource.query(
    `DELETE FROM refresh_tokens WHERE "expiresAt" < now() - interval '1 day'`
  );
}
