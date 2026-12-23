import type { EntityManager } from 'typeorm';
import type { TransactionType } from '../entities/CreditTransaction';

export interface Movement {
  userId: number;
  /** A positive whole number of credits. The sign comes from the function. */
  amount: number;
  type: TransactionType;
  description: string;
  /** What the web labels the row by. */
  referenceType: string;
  referenceId?: string | null;
  videoId?: number | null;
}

export interface Refund {
  userId: number;
  videoId: number;
  amount: number;
  description: string;
  referenceType: string;
}

// The casts are needed: a bare parameter in a select list is text.
const ADD = `
  WITH moved AS (
    UPDATE users SET credits = credits + $2::int WHERE id = $1::int RETURNING credits
  )
  INSERT INTO credit_transactions ("userId", amount, type, status, description, "referenceType", "referenceId", "videoId")
  SELECT $1::int, $2::int, $3::text, 'completed', $4::text, $5::text, $6::text, $7::int FROM moved
  RETURNING (SELECT credits FROM moved) AS balance`;

const TAKE = `
  WITH moved AS (
    UPDATE users SET credits = credits - $2::int WHERE id = $1::int AND credits >= $2::int RETURNING credits
  )
  INSERT INTO credit_transactions ("userId", amount, type, status, description, "referenceType", "referenceId", "videoId")
  SELECT $1::int, -$2::int, $3::text, 'completed', $4::text, $5::text, $6::text, $7::int FROM moved
  RETURNING (SELECT credits FROM moved) AS balance`;

// ON CONFLICT names no index on purpose: it must work before the unique index exists, and once it does.
const REFUND = `
  WITH refund AS (
    INSERT INTO credit_transactions ("userId", amount, type, status, description, "referenceType", "referenceId", "videoId")
    SELECT $1::int, $2::int, 'refund', 'completed', $3::text, $4::text, $5::text, $6::int
     WHERE NOT EXISTS (SELECT 1 FROM credit_transactions WHERE "videoId" = $6::int AND type = 'refund')
    ON CONFLICT DO NOTHING
    RETURNING "userId", amount
  ), moved AS (
    UPDATE users SET credits = users.credits + refund.amount FROM refund WHERE users.id = refund."userId"
    RETURNING users.credits
  )
  SELECT credits AS balance FROM moved`;

/** One statement moves the balance and writes its row, so neither exists without the other. */
async function move(
  manager: EntityManager,
  statement: string,
  amount: number,
  parameters: unknown[]
): Promise<number | null> {
  // A negative amount given to `addCredits` would be a debit that never checks the balance.
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new RangeError(`Not an amount of credits: ${amount}`);
  }
  const [row] = await manager.query(statement, parameters);
  return row?.balance ?? null;
}

const parametersOf = (movement: Movement) => [
  movement.userId,
  movement.amount,
  movement.type,
  movement.description,
  movement.referenceType,
  movement.referenceId ?? null,
  movement.videoId ?? null,
];

/** The balance after, or null when there is no such person. */
export const addCredits = (manager: EntityManager, movement: Movement) =>
  move(manager, ADD, movement.amount, parametersOf(movement));

/** The balance after, or null when it is not enough or there is no such person. */
export const takeCredits = (manager: EntityManager, movement: Movement) =>
  move(manager, TAKE, movement.amount, parametersOf(movement));

/** The balance after, or null when this video already has its refund and nothing was written. */
export const refundVideoCredits = (manager: EntityManager, refund: Refund) =>
  move(manager, REFUND, refund.amount, [
    refund.userId,
    refund.amount,
    refund.description,
    refund.referenceType,
    String(refund.videoId),
    refund.videoId,
  ]);
