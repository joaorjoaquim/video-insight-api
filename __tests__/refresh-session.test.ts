import './helpers/safe-env';
import type { FastifyInstance } from 'fastify';

jest.mock('../src/config/redis.config', () => ({
  initializeConnections: jest.fn(async () => {}),
  disconnectConnections: jest.fn(async () => {}),
  cacheService: undefined,
}));
jest.mock('../src/repositories/user.repository', () => ({
  UserRepository: { findOne: jest.fn() },
}));
jest.mock('../src/services/auth.service', () => ({
  ...jest.requireActual('../src/services/auth.service'),
  rotateRefreshToken: jest.fn(),
  revokeRefreshToken: jest.fn(),
  deleteExpiredSessions: jest.fn(),
}));
jest.mock('../src/services/share.service', () => ({
  deleteOldReports: jest.fn(async () => {}),
}));
jest.mock('../src/services/account.service', () => ({
  deleteOldEvents: jest.fn(async () => {}),
  deleteLeftovers: jest.fn(async () => {}),
}));
jest.mock('../src/services/promo.service', () => ({
  expirePromoCodes: jest.fn(),
}));
jest.mock('../src/lib/rate-limit-store', () => ({
  ...jest.requireActual('../src/lib/rate-limit-store'),
  deleteExpiredRateLimits: jest.fn(),
}));
// The sweep of abandoned videos runs for real, over the lists these two answer.
jest.mock('../src/lib/claim-video', () => ({
  ...jest.requireActual('../src/lib/claim-video'),
  findDead: jest.fn(async () => []),
  findWaiting: jest.fn(async () => []),
}));

import { buildServer } from '../src/server';
import { UserRepository } from '../src/repositories/user.repository';
import {
  deleteExpiredSessions,
  revokeRefreshToken,
  rotateRefreshToken,
} from '../src/services/auth.service';
import { runExpirePromoCodes } from '../src/services/cron.service';
import { expirePromoCodes } from '../src/services/promo.service';
import { deleteExpiredRateLimits } from '../src/lib/rate-limit-store';
import { findDead, findWaiting } from '../src/lib/claim-video';

const mocked = (fn: unknown) => fn as jest.Mock;
let app: FastifyInstance;
beforeAll(async () => {
  app = buildServer();
  await app.ready();
});
afterAll(() => app.close());
beforeEach(() => jest.clearAllMocks());

const post = (path: string, token?: string) =>
  app.inject({
    method: 'POST',
    url: `/auth/${path}`,
    ...(token && { cookies: { refresh_token: token } }),
  });

// The rotation itself needs a real database and its locks: scripts/api-session-check.ts, in the workspace.
describe('refresh', () => {
  it('trades the cookie and answers with the person, never the password', async () => {
    mocked(rotateRefreshToken).mockResolvedValue({ userId: 3, newToken: 'next' });
    mocked(UserRepository.findOne).mockResolvedValue({
      id: 3,
      name: 'Ana',
      email: 'ana@example.com',
      password: 'hash',
      credits: 40,
      githubUsername: null,
      githubStarClaimedWeb: false,
      githubForkClaimedWeb: false,
      githubStarClaimedApi: false,
      githubForkClaimedApi: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await post('refresh', 'old');
    expect(res.statusCode).toBe(200);
    expect(res.cookies).toEqual([
      expect.objectContaining({ name: 'refresh_token', value: 'next', httpOnly: true, sameSite: 'Lax' }),
    ]);
    expect(res.json()).toHaveProperty('accessToken');
    expect(res.body).not.toContain('hash');
  });

  it('a refusal never touches the cookie, which may already be a newer one', async () => {
    mocked(rotateRefreshToken).mockResolvedValueOnce(null).mockResolvedValueOnce({ userId: 3, newToken: 'next' });
    mocked(UserRepository.findOne).mockResolvedValue(null);
    for (const res of [await post('refresh'), await post('refresh', 'dead'), await post('refresh', 'orphan')]) {
      expect(res.statusCode).toBe(401);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(revokeRefreshToken).toHaveBeenCalledWith('next');
  });
});

describe('signing out', () => {
  it('clears the cookie, also when the session could not be ended', async () => {
    mocked(revokeRefreshToken).mockRejectedValue(new Error('down'));
    const res = await post('logout', 'mine');
    expect(res.statusCode).toBe(204);
    expect(res.cookies).toEqual([expect.objectContaining({ name: 'refresh_token', value: '' })]);
  });
});

describe('the daily clean-up', () => {
  it('runs both parts, and reports the one that failed', async () => {
    mocked(expirePromoCodes).mockRejectedValueOnce(new Error('promo')).mockResolvedValue(2);
    mocked(deleteExpiredSessions).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('sessions')).mockResolvedValue(undefined);
    await expect(runExpirePromoCodes()).rejects.toThrow('promo');
    expect(deleteExpiredSessions).toHaveBeenCalledTimes(1);
    await expect(runExpirePromoCodes()).rejects.toThrow('sessions');
    await expect(runExpirePromoCodes()).resolves.toEqual({ expired: 2 });
  });

  it('removes the ended rate-limit windows, and a failure there does not stop the other parts', async () => {
    mocked(expirePromoCodes).mockResolvedValue(2);
    mocked(deleteExpiredRateLimits).mockRejectedValueOnce(new Error('limits')).mockResolvedValue([0]);
    await expect(runExpirePromoCodes()).rejects.toThrow('limits');
    expect(expirePromoCodes).toHaveBeenCalledTimes(1);
    expect(deleteExpiredSessions).toHaveBeenCalledTimes(1);
    await expect(runExpirePromoCodes()).resolves.toEqual({ expired: 2 });
    expect(deleteExpiredRateLimits).toHaveBeenCalledTimes(2);
  });

  it('sweeps the abandoned videos, and a failure there does not stop the other parts', async () => {
    mocked(expirePromoCodes).mockResolvedValue(2);
    mocked(findDead).mockRejectedValueOnce(new Error('videos')).mockResolvedValue([]);
    // A part still working when the sweep fails is waited for, not abandoned.
    let hasFinished = false;
    mocked(deleteExpiredRateLimits).mockImplementationOnce(async () => {
      await new Promise((done) => setTimeout(done, 30));
      hasFinished = true;
      return [0];
    });
    await expect(runExpirePromoCodes()).rejects.toThrow('videos');
    expect(hasFinished).toBe(true);
    expect(expirePromoCodes).toHaveBeenCalledTimes(1);
    expect(deleteExpiredSessions).toHaveBeenCalledTimes(1);
    expect(deleteExpiredRateLimits).toHaveBeenCalledTimes(1);
    await expect(runExpirePromoCodes()).resolves.toEqual({ expired: 2 });
    expect(findDead).toHaveBeenCalledTimes(2);
    expect(findWaiting).toHaveBeenCalledTimes(1);
  });
});
