import { WriteDataSource } from '../config/db.config';
import type { RateLimitStore } from './rate-limit';

// One statement for every rule of a request. A window starts at a key's first counted request and the clock is the
// database's, so instances cannot disagree. ORDER BY k: two requests that share two keys lock them in the same order.
// clock_timestamp() and not now(): now() is when the statement began, and a statement that waited for a row another
// one was creating would measure that row's window from before it existed (a wait of 61 s in a window of 60).
const HIT = `
INSERT INTO rate_limit_hits AS r (key, hits, "expiresAt")
SELECT k, 1, clock_timestamp() + make_interval(secs => w)
  FROM unnest($1::text[], $2::int[]) AS t(k, w)
 ORDER BY k
ON CONFLICT (key) DO UPDATE SET
  hits = CASE WHEN r."expiresAt" <= clock_timestamp() THEN 1 ELSE r.hits + 1 END,
  "expiresAt" = CASE WHEN r."expiresAt" <= clock_timestamp() THEN EXCLUDED."expiresAt" ELSE r."expiresAt" END
RETURNING key, hits, GREATEST(1, CEIL(EXTRACT(EPOCH FROM "expiresAt" - clock_timestamp())))::int AS "retryAfterSeconds"`;

// In key order and skipping locked rows, so it never waits for a row an upsert holds and cannot deadlock with one.
// Ends in a SELECT: TypeORM answers a bare DELETE as [rows, count] and this as [{ deleted }].
const DELETE_EXPIRED = `
WITH gone AS (
  DELETE FROM rate_limit_hits WHERE key IN (
    SELECT key FROM rate_limit_hits WHERE "expiresAt" < now() ORDER BY key LIMIT 1000 FOR UPDATE SKIP LOCKED)
  RETURNING 1)
SELECT count(*)::int AS deleted FROM gone`;

const BATCH = 1000;
const MAX_BATCHES = 100;

export const postgresRateLimitStore: RateLimitStore = {
  hit: async (entries) =>
    WriteDataSource.query(HIT, [
      entries.map(({ key }) => key),
      entries.map(({ windowSeconds }) => windowSeconds),
    ]),
};

/** Removes the windows that ended, and returns how many each batch took. A row it skips goes the next day. */
export async function deleteExpiredRateLimits(): Promise<number[]> {
  const batches: number[] = [];
  for (let run = 0; run < MAX_BATCHES; run++) {
    const [{ deleted }] = await WriteDataSource.query(DELETE_EXPIRED);
    batches.push(deleted);
    if (deleted < BATCH) break;
  }
  return batches;
}
