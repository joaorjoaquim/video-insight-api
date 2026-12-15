import type { EntityManager } from 'typeorm';
import { connectionSource } from '../config/db.config';
import logger from '../config/logger';
import { ownsSession, revokeAllForUser } from './auth.service';
import { closeSharesOf } from './share.service';
import { lockSubmissions } from './submission.service';
import {
  keepUsageOf,
  lockDailyUsage,
} from './transcript-providers/daily-cap';

const VIDEOS_PER_PAGE = 10;

export type Deletion =
  | { result: 'deleted'; shareIds: string[] }
  | { result: 'gone' | 'mismatch' | 'not_here' };

const sameText = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Erases a person and everything that points to them, or nothing at all. `confirm` is the e-mail they typed, and the
 * session token proves that the request comes from where they are signed in. The locks are taken in the order the rest
 * of the API takes them.
 */
async function erase(
  manager: EntityManager,
  userId: number,
  confirm: string,
  sessionToken: string | undefined
): Promise<Deletion> {
  const [person] = await manager.query('SELECT email FROM users WHERE id = $1', [userId]);
  if (!person) return { result: 'gone' };
  if (!sameText(confirm, person.email)) return { result: 'mismatch' };
  if (!(await ownsSession(manager, sessionToken, userId))) return { result: 'not_here' };

  await revokeAllForUser(manager, userId);
  await lockSubmissions(manager, userId);
  await lockDailyUsage(manager);
  await manager.query('SELECT id FROM videos WHERE "userId" = $1 ORDER BY id FOR UPDATE', [userId]);
  const [locked] = await manager.query('SELECT "referralCode" FROM users WHERE id = $1 FOR UPDATE', [userId]);
  if (!locked) return { result: 'gone' };

  await keepUsageOf(manager, userId);
  const shareIds = await closeSharesOf(manager, userId);
  await manager.query('DELETE FROM refresh_tokens WHERE "userId" = $1', [userId]);
  await manager.query('DELETE FROM promo_code_redemptions WHERE "userId" = $1', [userId]);
  await manager.query('UPDATE users SET "referredByCode" = NULL WHERE "referredByCode" = $1', [locked.referralCode]);
  await manager.query(
    `UPDATE credit_transactions SET "referenceId" = NULL WHERE "referenceType" = 'referral_reward' AND "referenceId" = $1`,
    [String(userId)]
  );
  // Videos, their events and the ledger go with it.
  await manager.query('DELETE FROM users WHERE id = $1', [userId]);
  return { result: 'deleted', shareIds };
}

const DEADLOCK = '40P01';

export async function deleteAccount(
  userId: number,
  confirm: string,
  sessionToken: string | undefined
): Promise<Deletion> {
  const run = () =>
    connectionSource.transaction((manager) =>
      erase(manager, userId, confirm, sessionToken)
    );
  const deletion = await run().catch((error) => {
    if (error?.driverError?.code !== DEADLOCK) throw error;
    return run();
  });
  if (deletion.result === 'deleted') {
    logger.info({ links: deletion.shareIds.length }, 'account_deleted');
  }
  return deletion;
}

/** Everything kept about a person, ten videos at a time. The response schema says which fields leave. */
export async function exportAccount(userId: number, after: number) {
  const [account] = await connectionSource.query(
    `SELECT email, name, "avatarUrl", provider, "providerId", "githubUsername", "githubId", credits,
            "referralCode", "referredByCode", "createdAt"
       FROM users WHERE id = $1`,
    [userId]
  );
  if (!account) return null;

  const videos = await connectionSource.query(
    `SELECT v.id, v."videoUrl" AS url, v.title, v.duration, v.status, v."createdAt",
            v.dashboard->'meta'->>'language' AS language,
            v.dashboard->'summary' AS summary,
            v.dashboard->'insights' AS insights,
            v.dashboard->'mindMap' AS "mindMap",
            v.dashboard->'transcript' AS transcript,
            CASE WHEN v.dashboard->'transcript' IS NULL THEN v.transcription END AS transcription,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('id', s.id, 'createdAt', s."createdAt", 'revokedAt', s."revokedAt"))
                        FROM video_shares s WHERE s."videoId" = v.id), '[]') AS links
       FROM videos v WHERE v."userId" = $1 AND v.id > $2
      ORDER BY v.id LIMIT $3`,
    [userId, after, VIDEOS_PER_PAGE + 1]
  );
  const page = videos.slice(0, VIDEOS_PER_PAGE);
  const site = process.env.FRONTEND_URL || 'http://localhost:3000';
  for (const video of page) {
    video.links = video.links.map(({ id, ...dates }: { id: string }) => ({
      url: `${site}/v/${id}`,
      ...dates,
    }));
  }

  return {
    format: 1,
    exportedAt: new Date(),
    ...(after === 0 && {
      account,
      movements: await connectionSource.query(
        `SELECT amount, type, status, description, "createdAt" FROM credit_transactions WHERE "userId" = $1 ORDER BY id`,
        [userId]
      ),
      promoCodes: await connectionSource.query(
        `SELECT c.code, r."redeemedAt" FROM promo_code_redemptions r JOIN promo_codes c ON c.id = r."promoCodeId"
          WHERE r."userId" = $1 ORDER BY r.id`,
        [userId]
      ),
    }),
    videos: page,
    next: videos.length > VIDEOS_PER_PAGE ? page[page.length - 1].id : null,
  };
}

/* ─── The daily clean-up: nothing stays past what the privacy page says ─── */

/** The job runs once a day, so 29 days keep the promise of 30. */
export async function deleteOldEvents(): Promise<void> {
  await connectionSource.query(
    `DELETE FROM video_processing_logs WHERE "createdAt" < now() - interval '29 days'`
  );
}

export async function deleteLeftovers(): Promise<void> {
  await connectionSource.query(
    `DELETE FROM deleted_usage WHERE "createdAt" < now() - interval '2 days'`
  );
  for (const table of ['refresh_tokens', 'promo_code_redemptions']) {
    await connectionSource.query(
      `DELETE FROM ${table} t WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = t."userId")`
    );
  }
}
