import { WriteDataSource } from '../config/db.config';
import { UserRepository } from '../repositories/user.repository';
import { UserEntity } from '../entities/User';
import { grantCreditsInternal } from './credit.service';
import { deleteLeftovers, deleteOldEvents } from './account.service';
import { deleteExpiredSessions } from './auth.service';
import { expirePromoCodes } from './promo.service';
import { deleteOldReports } from './share.service';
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

export async function runWeeklyCreditRestore(): Promise<{ usersRestored: number; creditsGranted: number }> {
  logger.info({ floor: WEEKLY_CREDIT_FLOOR }, 'cron_weekly_credit_restore_start');

  try {
    const users = await UserRepository.find();
    let usersRestored = 0;
    let creditsGranted = 0;

    for (const user of users) {
      if (user.credits < WEEKLY_CREDIT_FLOOR) {
        const topUp = WEEKLY_CREDIT_FLOOR - user.credits;
        try {
          await grantCreditsInternal(
            user.id,
            topUp,
            `Weekly credit restore (floor: ${WEEKLY_CREDIT_FLOOR})`,
            'weekly_restore'
          );
          usersRestored++;
          creditsGranted += topUp;
        } catch (err) {
          // An account deleted halfway must not keep the others from their credits.
          logger.error({ err, userId: user.id }, 'cron_weekly_credit_restore_skipped');
        }
      }
    }

    logger.info({ usersRestored, creditsGranted, floor: WEEKLY_CREDIT_FLOOR }, 'cron_weekly_credit_restore_done');
    return { usersRestored, creditsGranted };
  } catch (err) {
    logger.error({ err }, 'cron_weekly_credit_restore_error');
    throw err;
  }
}
