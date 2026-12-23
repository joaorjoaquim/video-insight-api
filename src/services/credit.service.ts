import { connectionSource } from '../config/db.config';
import { CreditTransactionRepository } from '../repositories/credit-transaction.repository';
import { UserRepository } from '../repositories/user.repository';
import { VideoRepository } from '../repositories/video.repository';
import {
  TransactionType,
  TransactionStatus,
} from '../entities/CreditTransaction';
import { UserEntity } from '../entities/User';
import logger from '../config/logger';
import { addCredits, takeCredits } from '../lib/ledger';
import { secureCompare } from '../lib/secure-compare';

// Enhanced transaction interface with video information
export interface TransactionWithVideoInfo {
  id: number;
  amount: number;
  type: TransactionType;
  status: TransactionStatus;
  description: string;
  referenceId?: string;
  referenceType?: string;
  tokensUsed?: number;
  userId: number;
  videoId?: number;
  createdAt: Date;
  video?: {
    id: number;
    title: string;
    duration: number;
    status: string;
  } | null;
}

export interface AdminCreditRequest {
  userId: number;
  amount: number;
  description: string;
}

export interface AdminCreditRequestWithAuth extends AdminCreditRequest {
  adminHash: string;
}

export async function getUserCredits(userId: number): Promise<number> {
  const user = await UserRepository.findOne({ where: { id: userId } });
  return user?.credits || 0;
}

/** What somebody invited gets at signup. The balance after, or null when the account is already gone. */
export async function welcomeReferred(
  userId: number,
  referralCode: string
): Promise<number | null> {
  return connectionSource.transaction(async (manager) => {
    await manager.update(UserEntity, userId, { referredByCode: referralCode });
    return addCredits(manager, {
      userId,
      amount: 10,
      type: TransactionType.REFERRAL_REWARD,
      description: 'Referral signup bonus',
      referenceType: 'referral_signup',
    });
  });
}

/**
 * Pays whoever invited this person, once, when their first video completes. Never throws: the video is done either way.
 */
export async function rewardReferrer(refereeId: number): Promise<boolean> {
  try {
    const referee = await UserRepository.findOne({ where: { id: refereeId } });
    if (!referee?.referredByCode || referee.referralRewardGranted) return false;

    const completed = await VideoRepository.count({
      where: { userId: refereeId, status: 'completed' },
    });
    if (completed !== 1) return false;

    return await connectionSource.transaction(async (manager) => {
      const [referrer] = await manager.query(
        'SELECT id FROM users WHERE "referralCode" = $1 FOR UPDATE',
        [referee.referredByCode]
      );
      if (!referrer) return false;

      // The flag is claimed in the transaction that pays, so only one caller gets past it.
      const [claimed] = await manager.query(
        `UPDATE users SET "referralRewardGranted" = true
          WHERE id = $1 AND "referredByCode" = $2 AND "referralRewardGranted" = false RETURNING id`,
        [refereeId, referee.referredByCode]
      );
      if (!claimed.length) return false;

      await addCredits(manager, {
        userId: referrer.id,
        amount: 5,
        type: TransactionType.REFERRAL_REWARD,
        description: 'Referral reward',
        referenceType: 'referral_reward',
        referenceId: String(refereeId),
      });
      await manager.query(
        'UPDATE users SET "referralCreditsEarned" = "referralCreditsEarned" + 5 WHERE id = $1',
        [referrer.id]
      );
      return true;
    });
  } catch (err) {
    logger.error({ err, userId: refereeId }, 'referral_reward_trigger_error');
    return false;
  }
}

export async function getUserTransactionHistory(
  userId: number,
  limit?: number,
  cursor?: string
): Promise<{ transactions: TransactionWithVideoInfo[]; nextCursor: string | null }> {
  let cursorDate: Date | null = null;
  let cursorId: number | null = null;

  if (cursor) {
    const parts = cursor.split('|');
    if (parts.length === 2) {
      cursorDate = new Date(parts[0]);
      cursorId = parseInt(parts[1], 10);
    }
  }

  const queryBuilder = CreditTransactionRepository.createQueryBuilder('transaction')
    .leftJoin('transaction.video', 'video')
    .addSelect(['video.id', 'video.title', 'video.duration', 'video.status'])
    .where('transaction.userId = :userId', { userId })
    .orderBy('transaction.createdAt', 'DESC')
    .addOrderBy('transaction.id', 'DESC');

  if (cursorDate && !isNaN(cursorDate.getTime()) && cursorId !== null && !isNaN(cursorId)) {
    queryBuilder.andWhere(
      '(transaction.createdAt < :cursorDate OR (transaction.createdAt = :cursorDate AND transaction.id < :cursorId))',
      { cursorDate, cursorId }
    );
  }

  if (limit) {
    queryBuilder.limit(limit);
  }

  const transactions = await queryBuilder.getMany();

  const nextCursor = transactions.length === limit
    ? `${transactions[transactions.length - 1].createdAt.toISOString()}|${transactions[transactions.length - 1].id}`
    : null;

  const enhancedTransactions: TransactionWithVideoInfo[] = transactions.map(
    (transaction) => {
      const enhancedTransaction: TransactionWithVideoInfo = { ...transaction };

      if (transaction.video) {
        enhancedTransaction.video = {
          id: transaction.video.id,
          title: transaction.video.title || 'Untitled Video',
          duration: transaction.video.duration || 0,
          status: transaction.video.status,
        };
      }

      return enhancedTransaction;
    }
  );

  return {
    transactions: enhancedTransactions,
    nextCursor,
  };
}

export async function grantCredits(
  request: AdminCreditRequest,
  adminHash: string
): Promise<{ success: boolean; message: string }> {
  const { userId, amount, description } = request;

  // Verify admin hash
  const expectedHash = process.env.ADMIN_CREDIT_HASH;
  if (!secureCompare(adminHash, expectedHash)) {
    return { success: false, message: 'Invalid admin hash' };
  }

  const balance = await addCredits(connectionSource.manager, {
    userId,
    amount,
    type: TransactionType.ADMIN_GRANT,
    description,
    referenceType: 'admin_action',
  });
  if (balance === null) {
    return { success: false, message: 'User not found' };
  }

  return {
    success: true,
    message: `Granted ${amount} credits to user ${userId}`,
  };
}

export async function deductCredits(
  request: AdminCreditRequest,
  adminHash: string
): Promise<{ success: boolean; message: string }> {
  const { userId, amount, description } = request;

  // Verify admin hash
  const expectedHash = process.env.ADMIN_CREDIT_HASH;
  if (!secureCompare(adminHash, expectedHash)) {
    return { success: false, message: 'Invalid admin hash' };
  }

  const user = await UserRepository.findOne({
    select: { id: true },
    where: { id: userId },
  });
  if (!user) {
    return { success: false, message: 'User not found' };
  }

  const balance = await takeCredits(connectionSource.manager, {
    userId,
    amount,
    type: TransactionType.ADMIN_DEDUCT,
    description,
    referenceType: 'admin_action',
  });
  if (balance === null) {
    return { success: false, message: 'User does not have enough credits' };
  }

  return {
    success: true,
    message: `Deducted ${amount} credits from user ${userId}`,
  };
}
