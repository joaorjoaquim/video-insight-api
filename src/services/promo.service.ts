import { WriteDataSource } from '../config/db.config';
import { PromoCodeRepository } from '../repositories/promo-code.repository';
import { PromoCodeEntity } from '../entities/PromoCode';
import { TransactionType } from '../entities/CreditTransaction';
import { addCredits } from '../lib/ledger';
import logger from '../config/logger';

export interface CreatePromoCodeInput {
  code: string;
  credits: number;
  maxUses?: number | null;
  expiresAt?: Date | null;
  description?: string | null;
}

export interface RedeemResult {
  success: boolean;
  credits?: number;
  coinsAdded?: number;
  message: string;
  statusCode: number;
}

export async function createPromoCode(input: CreatePromoCodeInput): Promise<PromoCodeEntity> {
  const code = input.code.trim().toUpperCase();

  const existing = await PromoCodeRepository.findOne({ where: { code } });
  if (existing) {
    throw Object.assign(new Error('Promo code already exists'), { statusCode: 409 });
  }

  const promo = PromoCodeRepository.create({
    code,
    credits: input.credits,
    maxUses: input.maxUses ?? null,
    expiresAt: input.expiresAt ?? null,
    description: input.description ?? null,
    isActive: true,
    usedCount: 0,
  });

  const saved = await PromoCodeRepository.save(promo);
  logger.info({ promoId: saved.id, code: saved.code, credits: saved.credits }, 'promo_code_created');
  return saved;
}

export async function listPromoCodes(): Promise<{ promoCodes: PromoCodeEntity[]; total: number }> {
  const [promoCodes, total] = await PromoCodeRepository.findAndCount({
    order: { createdAt: 'DESC' },
  });
  return { promoCodes, total };
}

/** All or nothing. The code's row is locked first, so what is checked here is still true at the commit. */
export async function redeemPromoCode(userId: number, rawCode: string): Promise<RedeemResult> {
  const code = rawCode.trim().toUpperCase();

  const result = await WriteDataSource.transaction(async (manager): Promise<RedeemResult> => {
    const [promo] = await manager.query(
      `SELECT id, credits, "isActive", "expiresAt", "maxUses", "usedCount"
         FROM promo_codes WHERE code = $1 FOR UPDATE`,
      [code]
    );
    const refuse = (reason: string, statusCode: number, message: string): RedeemResult => {
      logger.warn({ userId, code, promoId: promo?.id }, `promo_redeem_${reason}`);
      return { success: false, message, statusCode };
    };

    if (!promo) return refuse('not_found', 400, 'Promo code not found or invalid');

    const [mine] = await manager.query(
      'SELECT 1 FROM promo_code_redemptions WHERE "userId" = $1 AND "promoCodeId" = $2',
      [userId, promo.id]
    );
    if (mine) return refuse('already_used', 409, 'You have already redeemed this promo code');
    if (!promo.isActive) return refuse('inactive', 400, 'Promo code is no longer active');
    if (promo.expiresAt && promo.expiresAt < new Date()) {
      return refuse('expired', 400, 'Promo code has expired');
    }
    if (promo.maxUses !== null && promo.usedCount >= promo.maxUses) {
      return refuse('exhausted', 400, 'Promo code has reached its usage limit');
    }

    await manager.query(
      'INSERT INTO promo_code_redemptions ("userId", "promoCodeId") VALUES ($1, $2)',
      [userId, promo.id]
    );
    await manager.query(
      'UPDATE promo_codes SET "usedCount" = "usedCount" + 1 WHERE id = $1',
      [promo.id]
    );
    const balance = await addCredits(manager, {
      userId,
      amount: promo.credits,
      type: TransactionType.ADMIN_GRANT,
      description: `Promo code: ${code}`,
      referenceType: 'promo_code',
      referenceId: code,
    });
    // The account was deleted meanwhile. Throwing gives the code its use back.
    if (balance === null) throw new Error('promo_redeem_user_gone');

    return {
      success: true,
      credits: balance,
      coinsAdded: promo.credits,
      message: `Promo code redeemed successfully! You received ${promo.credits} credits.`,
      statusCode: 200,
    };
  });
  if (result.success) {
    logger.info({ userId, code, credits: result.coinsAdded }, 'promo_redeem_success');
  }
  return result;
}

export async function expirePromoCodes(): Promise<number> {
  const result = await PromoCodeRepository.createQueryBuilder()
    .update(PromoCodeEntity)
    .set({ isActive: false })
    .where('isActive = :active', { active: true })
    .andWhere('expiresAt IS NOT NULL')
    .andWhere('expiresAt < :now', { now: new Date() })
    .execute();

  const count = result.affected ?? 0;
  if (count > 0) {
    logger.info({ count }, 'promo_codes_expired');
  }
  return count;
}
