import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import type { EntityManager } from 'typeorm';
import { TransactionType } from '../src/entities/CreditTransaction';
import { addCredits, refundVideoCredits, takeCredits } from '../src/lib/ledger';

const query = jest.fn();
const manager = { query } as unknown as EntityManager;
beforeEach(() => query.mockReset());

const movement = (amount: number) => ({
  userId: 7,
  amount,
  type: TransactionType.ADMIN_GRANT,
  description: 'Gift',
  referenceType: 'admin_action',
});
const refund = (amount: number) => ({
  userId: 7,
  videoId: 1,
  amount,
  description: 'Refund: x',
  referenceType: 'ai_refund',
});
const MOVES = [
  ['addCredits', (amount: number) => addCredits(manager, movement(amount)), [7, 5, 'admin_grant', 'Gift', 'admin_action', null, null]],
  ['takeCredits', (amount: number) => takeCredits(manager, movement(amount)), [7, 5, 'admin_grant', 'Gift', 'admin_action', null, null]],
  ['refundVideoCredits', (amount: number) => refundVideoCredits(manager, refund(amount)), [7, 5, 'Refund: x', 'ai_refund', '1', 1]],
] as const;

describe.each(MOVES)('%s', (_name, move, parameters) => {
  it.each([0, -5, 2.5, NaN])('refuses %p before asking the database', async (amount) => {
    await expect(move(amount)).rejects.toThrow(RangeError);
    expect(query).not.toHaveBeenCalled();
  });

  it('is one statement, and answers the balance after it', async () => {
    query.mockResolvedValue([{ balance: 0 }]);
    expect(await move(5)).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual(parameters);
  });

  it('answers null when nothing moved', async () => {
    query.mockResolvedValue([]);
    expect(await move(5)).toBeNull();
  });
});

it('only the ledger, the submission and the deletion of an account write balances or ledger rows', () => {
  const WRITES = [
    /CreditTransactionRepository\s*\.\s*(save|insert|update|delete|remove|upsert)\b/,
    /\b(insert|update|delete|upsert)\(\s*CreditTransactionEntity\b/,
    /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"?credit_transactions\b/i,
    /\bSET\s+"?credits"?\s*=/i,
    /\.set\(\s*\{[^}]*\bcredits\b/,
    /\b(UserRepository\s*\.\s*(update|increment|decrement)|(update|increment|decrement)\(\s*UserEntity)\b[^;]*\bcredits\b/,
  ];
  const src = path.join(__dirname, '../src');
  const writers = (readdirSync(src, { recursive: true }) as string[])
    .map((file) => file.split(path.sep).join('/'))
    .filter((file) => file.endsWith('.ts') && !file.startsWith('migrations/'))
    .filter((file) => {
      const code = readFileSync(path.join(src, file), 'utf8');
      return WRITES.some((write) => write.test(code));
    });
  expect(writers.sort()).toEqual([
    'lib/ledger.ts',
    'services/account.service.ts',
    'services/submission.service.ts',
  ]);
});
