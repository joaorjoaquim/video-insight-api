import { WriteDataSource } from '../config/db.config';
import { TransactionType } from '../entities/CreditTransaction';
import { deleteLeftovers, deleteOldEvents } from './account.service';
import { deleteExpiredSessions } from './auth.service';
import { expirePromoCodes } from './promo.service';
import { deleteOldReports } from './share.service';
import { addCredits } from '../lib/ledger';
import { deleteExpiredRateLimits } from '../lib/rate-limit-store';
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
