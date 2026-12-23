import './helpers/safe-env';

jest.mock('../src/config/db.config', () => {
  const source = { transaction: jest.fn(), getRepository: jest.fn(() => ({})) };
  return { connectionSource: source, WriteDataSource: source };
});
jest.mock('../src/lib/ledger', () => ({ addCredits: jest.fn() }));

import { WriteDataSource } from '../src/config/db.config';
import { addCredits } from '../src/lib/ledger';
import { redeemPromoCode } from '../src/services/promo.service';

const mocked = (fn: unknown) => fn as jest.Mock;
const query = jest.fn();

const CODE = { id: 3, credits: 10, isActive: true, expiresAt: null, maxUses: null, usedCount: 0 };
const YESTERDAY = new Date(Date.now() - 86_400_000);
const written = () => query.mock.calls.filter(([sql]) => /^\s*(INSERT|UPDATE)/.test(sql)).length;

/** What the database answers: the code's row, then whether this person already used it. */
function stored(code: object | null, used = false) {
  query.mockReset().mockResolvedValue([]);
  query.mockResolvedValueOnce(code ? [code] : []).mockResolvedValueOnce(used ? [{}] : []);
}

beforeEach(() => {
  mocked(WriteDataSource.transaction).mockReset().mockImplementation((run) => run({ query }));
  mocked(addCredits).mockReset().mockResolvedValue(110);
});

it.each([
  ['unknown', null, false, 400, 'Promo code not found or invalid'],
  ['already used', CODE, true, 409, 'You have already redeemed this promo code'],
  ['already used, and since expired and used up', { ...CODE, isActive: false, expiresAt: YESTERDAY, maxUses: 1, usedCount: 1 }, true, 409, 'You have already redeemed this promo code'],
  ['inactive', { ...CODE, isActive: false }, false, 400, 'Promo code is no longer active'],
  ['expired', { ...CODE, expiresAt: YESTERDAY }, false, 400, 'Promo code has expired'],
  ['used up', { ...CODE, maxUses: 2, usedCount: 2 }, false, 400, 'Promo code has reached its usage limit'],
])('refuses a code that is %s, and writes nothing', async (_name, code, used, statusCode, message) => {
  stored(code, used);
  expect(await redeemPromoCode(7, ' gift ')).toEqual({ success: false, statusCode, message });
  expect(query.mock.calls[0]).toEqual([expect.stringContaining('FOR UPDATE'), ['GIFT']]);
  expect(written()).toBe(0);
  expect(addCredits).not.toHaveBeenCalled();
});

it('answers the balance the ledger returned', async () => {
  stored(CODE);
  expect(await redeemPromoCode(7, 'gift')).toEqual({
    success: true,
    credits: 110,
    coinsAdded: 10,
    message: 'Promo code redeemed successfully! You received 10 credits.',
    statusCode: 200,
  });
  expect(written()).toBe(2);
  expect(addCredits).toHaveBeenCalledWith(
    { query },
    expect.objectContaining({ userId: 7, amount: 10, type: 'admin_grant', referenceType: 'promo_code', referenceId: 'GIFT' })
  );
});

it('rejects when the person is gone, so the transaction rolls back', async () => {
  stored(CODE);
  mocked(addCredits).mockResolvedValue(null);
  await expect(redeemPromoCode(7, 'gift')).rejects.toThrow('promo_redeem_user_gone');
});
