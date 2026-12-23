import { WriteDataSource } from '../config/db.config';
import { TransactionType } from '../entities/CreditTransaction';
import { deleteLeftovers, deleteOldEvents } from './account.service';
import { deleteExpiredSessions } from './auth.service';
import { expirePromoCodes } from './promo.service';
import { deleteOldReports } from './share.service';
import { findDead, findWaiting } from '../lib/claim-video';
import { addCredits } from '../lib/ledger';
import { deleteExpiredRateLimits } from '../lib/rate-limit-store';
import { reapVideo, startAnalysis } from './video-pipeline.service';
import { getVideoState } from './video-read.service';
import logger from '../config/logger';

export const WEEKLY_CREDIT_FLOOR = parseInt(process.env.WEEKLY_CREDIT_FLOOR || '100', 10);

/** The daily clean-up. One part failing does not stop the other. */
export async function runExpirePromoCodes(): Promise<{ expired: number }> {
  logger.info('cron_expire_promo_codes_start');
  let expired = 0;
  const parts = await Promise.allSettled([
    expirePromoCodes().then((count) => {
      expired = count;
    }),
    deleteExpiredSessions(),
    deleteOldReports(),
    deleteOldEvents(),
    deleteLeftovers(),
    deleteExpiredRateLimits(),
    sweepAbandonedVideos(),
  ]);

  const failures = parts.flatMap((part) =>
    part.status === 'rejected' ? [part.reason] : []
  );
  for (const err of failures) {
    logger.error({ err }, 'cron_expire_promo_codes_error');
  }
  if (failures.length) throw failures[0];

  logger.info({ expired }, 'cron_expire_promo_codes_done');
  return { expired };
}

// The function has 300 s. Settling a dead video is a few queries; an analysis may take 120 s, so none starts late.
const SWEEP_DEAD = 50;
const SWEEP_ANALYSES = 2;
const SWEEP_WAITING = 10;
const SWEEP_LAST_START_MS = 100_000;

type SweepOutcome = 'reaped' | 'analyzed' | 'failed' | 'left';

/**
 * Settles what nobody is polling. A dead video is failed and refunded. A video that waits for its analysis is
 * finished, at most two a run and none after one that failed: the same call its owner's return would make.
 * It never starts a transcript. Every step claims its row, so a poll or a second run at the same time is harmless.
 */
export async function sweepAbandonedVideos(): Promise<
  Record<'dead' | SweepOutcome | 'errors', number>
> {
  const startedAt = Date.now();
  const counts = { dead: 0, reaped: 0, analyzed: 0, failed: 0, left: 0, errors: 0 };
  logger.info('cron_sweep_videos_start');

  // One video's failure must not keep the others unsettled.
  const settle = async (videoId: number, work: () => Promise<SweepOutcome>) => {
    try {
      const outcome = await work();
      counts[outcome]++;
      logger.info({ videoId, outcome }, 'cron_sweep_video');
    } catch (error) {
      counts.errors++;
      // Not the error itself: a database error carries its query and parameters, which may be a whole transcript.
      logger.error(
        {
          videoId,
          errorName: error instanceof Error ? error.name : 'Unknown',
          errorMessage: error instanceof Error ? error.message : String(error),
        },
        'cron_sweep_video_error'
      );
    }
  };

  const dead = await findDead(SWEEP_DEAD);
  counts.dead = dead.length;
  for (const videoId of dead) {
    await settle(videoId, async () =>
      (await reapVideo(videoId)) ? 'reaped' : 'left'
    );
  }

  let analysesLeft = SWEEP_ANALYSES;
  for (const videoId of await findWaiting(SWEEP_WAITING)) {
    await settle(videoId, async () => {
      const isLate = Date.now() - startedAt >= SWEEP_LAST_START_MS;
      if (analysesLeft <= 0 || isLate) return 'left';

      let hasStarted: boolean;
      try {
        hasStarted = await startAnalysis(videoId);
      } catch (error) {
        analysesLeft = 0;
        throw error;
      }
      if (!hasStarted) return 'left';
      analysesLeft--;

      const status = (await getVideoState(videoId))?.status;
      if (status === 'completed') return 'analyzed';
      if (status !== 'failed') return 'left';
      // A refusal is likely the provider's, and the next video would meet it too.
      analysesLeft = 0;
      return 'failed';
    });
  }

  logger.info(
    { ...counts, isFull: counts.dead === SWEEP_DEAD },
    'cron_sweep_videos_done'
  );
  if (counts.errors) {
    throw new Error(`sweep: ${counts.errors} video(s) not settled`);
  }
  return counts;
}

/** The balance is read again under a lock, so a second run, or a debit in between, never pays twice. */
async function topUpToFloor(userId: number): Promise<number> {
  return WriteDataSource.transaction(async (manager) => {
    const [person] = await manager.query(
      'SELECT credits FROM users WHERE id = $1 FOR UPDATE',
      [userId]
    );
    if (!person || person.credits >= WEEKLY_CREDIT_FLOOR) return 0;

    const amount = WEEKLY_CREDIT_FLOOR - person.credits;
    await addCredits(manager, {
      userId,
      amount,
      type: TransactionType.ADMIN_GRANT,
      description: `Weekly credit restore (floor: ${WEEKLY_CREDIT_FLOOR})`,
      referenceType: 'weekly_restore',
    });
    return amount;
  });
}

export async function runWeeklyCreditRestore(): Promise<{ usersRestored: number; creditsGranted: number }> {
  logger.info({ floor: WEEKLY_CREDIT_FLOOR }, 'cron_weekly_credit_restore_start');

  try {
    const below: { id: number }[] = await WriteDataSource.query(
      'SELECT id FROM users WHERE credits < $1 ORDER BY id',
      [WEEKLY_CREDIT_FLOOR]
    );
    let usersRestored = 0;
    let creditsGranted = 0;

    for (const { id } of below) {
      try {
        const topUp = await topUpToFloor(id);
        if (topUp > 0) {
          usersRestored++;
          creditsGranted += topUp;
        }
      } catch (err) {
        // One person's failure must not keep the others from their credits.
        logger.error({ err, userId: id }, 'cron_weekly_credit_restore_skipped');
      }
    }

    logger.info({ usersRestored, creditsGranted, floor: WEEKLY_CREDIT_FLOOR }, 'cron_weekly_credit_restore_done');
    return { usersRestored, creditsGranted };
  } catch (err) {
    logger.error({ err }, 'cron_weekly_credit_restore_error');
    throw err;
  }
}
