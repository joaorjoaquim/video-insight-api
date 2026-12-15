import { WriteDataSource } from '../config/db.config';
import { UserRepository } from '../repositories/user.repository';
import { UserEntity } from '../entities/User';
import { grantCreditsInternal } from './credit.service';
import { deleteExpiredSessions } from './auth.service';
import { expirePromoCodes } from './promo.service';
import logger from '../config/logger';

export const WEEKLY_CREDIT_FLOOR = parseInt(process.env.WEEKLY_CREDIT_FLOOR || '100', 10);

/** The daily clean-up. One part failing does not stop the other. */
export async function runExpirePromoCodes(): Promise<{ expired: number }> {
  logger.info('cron_expire_promo_codes_start');
  const [promos, sessions] = await Promise.allSettled([
    expirePromoCodes(),
    deleteExpiredSessions(),
  ]);

  for (const part of [promos, sessions]) {
    if (part.status === 'rejected') {
      logger.error({ err: part.reason }, 'cron_expire_promo_codes_error');
    }
  }
  if (promos.status === 'rejected') throw promos.reason;
  if (sessions.status === 'rejected') throw sessions.reason;

  logger.info({ expired: promos.value }, 'cron_expire_promo_codes_done');
  return { expired: promos.value };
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
        await grantCreditsInternal(
          user.id,
          topUp,
          `Weekly credit restore (floor: ${WEEKLY_CREDIT_FLOOR})`,
          'weekly_restore'
        );
        usersRestored++;
        creditsGranted += topUp;
      }
    }

    logger.info({ usersRestored, creditsGranted, floor: WEEKLY_CREDIT_FLOOR }, 'cron_weekly_credit_restore_done');
    return { usersRestored, creditsGranted };
  } catch (err) {
    logger.error({ err }, 'cron_weekly_credit_restore_error');
    throw err;
  }
}
