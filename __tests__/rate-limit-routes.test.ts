import './helpers/safe-env';
import type { FastifyInstance } from 'fastify';
import bcrypt from 'bcrypt';

jest.mock('../src/config/redis.config', () => ({
  initializeConnections: jest.fn(async () => {}),
  disconnectConnections: jest.fn(async () => {}),
  cacheService: undefined,
}));
jest.mock('../src/config/db.config', () => {
  const source = {
    isInitialized: true,
    query: jest.fn(),
    transaction: jest.fn(),
    getRepository: jest.fn(() => ({})),
  };
  return {
    WriteDataSource: source,
    ReadDataSource: source,
    connectionSource: source,
    connect: jest.fn(async () => {}),
    disconnect: jest.fn(async () => {}),
  };
});
jest.mock('../src/repositories/video.repository', () => ({
  VideoRepository: { findOne: jest.fn(), createQueryBuilder: jest.fn() },
}));
jest.mock('../src/repositories/user.repository', () => ({
  UserRepository: { findOne: jest.fn() },
}));
jest.mock('../src/lib/log-video-event', () => ({
  logVideoEvent: jest.fn(async () => {}),
  getVideoTrace: jest.fn(),
}));
jest.mock('../src/lib/claim-video', () => ({
  claimForTranscription: jest.fn(async () => false),
  claimForAnalysis: jest.fn(async () => false),
  claimStale: jest.fn(async () => false),
}));
jest.mock('../src/services/submission.service', () => ({
  createVideoWithCredits: jest.fn(),
}));
jest.mock('../src/services/user.service', () => ({
  ...jest.requireActual('../src/services/user.service'),
  getUserByEmail: jest.fn(),
}));
jest.mock('../src/services/auth.service', () => ({
  ...jest.requireActual('../src/services/auth.service'),
  rotateRefreshToken: jest.fn(),
  revokeRefreshToken: jest.fn(),
}));
jest.mock('../src/services/promo.service', () => ({
  redeemPromoCode: jest.fn(),
}));
jest.mock('../src/services/share.service', () => ({
  openShareOf: jest.fn(),
  readShared: jest.fn(async () => 'missing'),
  reportShare: jest.fn(async () => 'missing'),
}));
jest.mock('../src/services/account.service', () => ({
  exportAccount: jest.fn(async () => null),
  deleteAccount: jest.fn(async () => ({ result: 'mismatch' })),
}));

import { buildServer } from '../src/server';
import logger from '../src/config/logger';
import { waitText } from '../src/lib/rate-limit';
import { claimForTranscription } from '../src/lib/claim-video';
import { rotateRefreshToken } from '../src/services/auth.service';
import { redeemPromoCode } from '../src/services/promo.service';
import { createVideoWithCredits } from '../src/services/submission.service';
import { getUserByEmail } from '../src/services/user.service';
import { MemoryRateLimitStore } from './helpers/memory-rate-limit-store';

const mocked = (fn: unknown) => fn as jest.Mock;
const findByEmail = mocked(getUserByEmail);

// The in-memory guard answers 100 a minute per address with the same status, body and code: a case that shared an
// address with another could pass or fail because of the wrong limiter.
let addresses = 0;
const freshAddress = () => `10.9.${Math.floor(addresses / 250)}.${(addresses++ % 250) + 1}`;
let people = 1000;
const freshPerson = () => ++people;

const warn = jest.fn();
const servers: FastifyInstance[] = [];
let unhandled: jest.SpyInstance;
let store: MemoryRateLimitStore;
let a: FastifyInstance;
let b: FastifyInstance;

async function server(rateLimitStore: MemoryRateLimitStore = store) {
  const app = buildServer({ rateLimitStore });
  await app.ready();
  // LOG_LEVEL is silent here, and the limiter looks `fastify.log.warn` up at each call.
  app.log.warn = warn as unknown as typeof app.log.warn;
  servers.push(app);
  return app;
}

const lines = (message: string) =>
  warn.mock.calls.filter(([, text]) => text === message).map(([fields]) => fields);
const waitOf = (res: { headers: Record<string, unknown> }) => Number(res.headers['retry-after']);
const as = (userId: number) => ({
  authorization: `Bearer ${a.jwt.sign({ userId, email: `person-${userId}@example.com` })}`,
});
const login = (app: FastifyInstance, remoteAddress: string, email: string, headers = {}) =>
  app.inject({
    method: 'POST',
    url: '/auth/login',
    remoteAddress,
    headers,
    payload: { email, password: 'a-wrong-one' },
  });

beforeAll(async () => {
  unhandled = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
  store = new MemoryRateLimitStore();
  a = await server();
  b = await server();
});
afterAll(async () => {
  await Promise.all(servers.map((app) => app.close()));
  unhandled.mockRestore();
});
beforeEach(() => {
  jest.clearAllMocks();
  findByEmail.mockResolvedValue(null);
});

describe('login', () => {
  it('the eleventh in a minute from one address is refused before its handler, in the words the web reads', async () => {
    const address = freshAddress();
    const answers = [];
    for (let n = 1; n <= 11; n++) answers.push(await login(a, address, `eleven-${n}@example.com`));

    expect(answers.slice(0, 10).map((res) => res.statusCode)).toEqual(Array(10).fill(401));
    const refused = answers[10];
    const wait = waitOf(refused);
    expect(refused.statusCode).toBe(429);
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(60);
    expect(refused.json()).toEqual({
      message: 'Too many requests, retry in ' + waitText(wait),
      code: 'RATE_LIMITED',
    });
    expect(refused.json().message).toBe('Too many requests, retry in 1 minute');
    expect(findByEmail).toHaveBeenCalledTimes(10);

    expect(lines('rate_limited')).toEqual([{ rule: 'login_ip' }]);
    const again = await login(a, address, 'eleven-12@example.com');
    expect(again.statusCode).toBe(429);
    expect(lines('rate_limited')).toHaveLength(1);
    expect(findByEmail).toHaveBeenCalledTimes(10);

    expect(unhandled).not.toHaveBeenCalled();
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(address);
    expect(logged).not.toContain('example.com');
    for (const key of store.keys) {
      expect(key).toMatch(/^[a-z_]+:[0-9a-f]{32}$/);
      expect(logged).not.toContain(key.split(':')[1]);
    }
    expect(store.keys.join()).not.toContain(address);
    expect(store.keys.join()).not.toContain('eleven-');
  });

  it('ten on one instance and the eleventh on another: the count is shared', async () => {
    const address = freshAddress();
    const first = [];
    for (let n = 1; n <= 10; n++) first.push((await login(a, address, `shared-${n}@example.com`)).statusCode);
    const eleventh = await login(b, address, 'shared-11@example.com');

    expect(first).toEqual(Array(10).fill(401));
    expect(eleventh.statusCode).toBe(429);
    expect(eleventh.json().code).toBe('RATE_LIMITED');
    expect(findByEmail).toHaveBeenCalledTimes(10);
  });

  it('eleven addresses on one e-mail: refused for minutes, the same with and without an account', async () => {
    const storedHash = await bcrypt.hash('the-right-one', 4);
    const attempts = async (email: string, user: object | null) => {
      findByEmail.mockResolvedValue(user);
      const seen = [];
      for (let n = 1; n <= 11; n++) {
        const res = await login(n % 2 ? a : b, freshAddress(), email);
        seen.push({ status: res.statusCode, body: res.payload, wait: res.headers['retry-after'] });
      }
      return seen;
    };

    const nobody = await attempts('nobody@example.com', null);
    const somebody = await attempts('somebody@example.com', {
      id: 1,
      email: 'somebody@example.com',
      password: storedHash,
    });

    expect(nobody.slice(0, 10).map(({ status }) => status)).toEqual(Array(10).fill(401));
    expect(nobody[10].status).toBe(429);
    expect(JSON.parse(nobody[10].body)).toEqual({
      message: 'Too many requests, retry in 15 minutes',
      code: 'RATE_LIMITED',
    });
    expect(Number(nobody[10].wait)).toBe(900);
    expect(somebody).toEqual(nobody);
    expect(lines('rate_limited')).toEqual([{ rule: 'login_email' }, { rule: 'login_email' }]);
  });

  it('capitals do not make another bucket', async () => {
    const from = store.calls.length;
    const spellings = ['Case@Example.com', 'case@example.com'];
    for (let n = 0; n < 10; n++) {
      expect((await login(a, freshAddress(), spellings[n % 2])).statusCode).toBe(401);
    }
    expect((await login(a, freshAddress(), 'CASE@EXAMPLE.COM')).statusCode).toBe(429);

    const emailKeys = store.calls
      .slice(from)
      .flat()
      .filter(({ key }) => key.startsWith('login_email:'));
    expect(emailKeys).toHaveLength(11);
    expect(new Set(emailKeys.map(({ key }) => key)).size).toBe(1);
  });

  it('counts the three rules of a login in one call to the store', async () => {
    const from = store.calls.length;
    await login(a, freshAddress(), 'three@example.com');
    const calls = store.calls.slice(from);
    expect(calls).toHaveLength(1);
    expect(calls[0].map(({ key, windowSeconds }) => [key.split(':')[0], windowSeconds])).toEqual([
      ['login_ip', 60],
      ['login_ip_hour', 3600],
      ['login_email', 900],
    ]);
  });

  it('a body the schema refuses is a 400 and is not counted', async () => {
    const from = store.calls.length;
    const res = await a.inject({
      method: 'POST',
      url: '/auth/login',
      remoteAddress: freshAddress(),
      payload: { email: ' spaced@example.com ', password: 'a-wrong-one' },
    });
    expect(res.statusCode).toBe(400);
    expect(store.calls).toHaveLength(from);
  });

  it('on Vercel the forwarded address is the bucket, elsewhere the header is ignored', async () => {
    const bucketsOf = async (onVercel: boolean) => {
      const own = new MemoryRateLimitStore();
      if (onVercel) process.env.VERCEL = '1';
      let app: FastifyInstance;
      try {
        app = await server(own);
      } finally {
        delete process.env.VERCEL;
      }
      const remoteAddress = freshAddress();
      for (const forwarded of ['198.51.100.1', '198.51.100.2']) {
        await login(app, remoteAddress, 'forwarded@example.com', { 'x-forwarded-for': forwarded });
      }
      return new Set(own.keys.filter((key) => key.startsWith('login_ip:'))).size;
    };

    expect(await bucketsOf(true)).toBe(2);
    expect(await bucketsOf(false)).toBe(1);
  });
});

describe('rules that go by the person', () => {
  const redeem = (headers: Record<string, string>, remoteAddress: string) =>
    a.inject({ method: 'POST', url: '/credits/redeem', remoteAddress, headers, payload: { code: 'WELCOME' } });

  beforeEach(() => {
    mocked(redeemPromoCode).mockResolvedValue({ success: false, statusCode: 400, message: 'Invalid promo code' });
  });

  it('redeem: six people behind one address all get in, and one person gets five tries an hour', async () => {
    const address = freshAddress();
    for (let n = 0; n < 6; n++) {
      expect((await redeem(as(freshPerson()), address)).statusCode).toBe(400);
    }
    expect(redeemPromoCode).toHaveBeenCalledTimes(6);

    mocked(redeemPromoCode).mockClear();
    const person = freshPerson();
    const tries = [];
    for (let n = 0; n < 6; n++) tries.push(await redeem(as(person), freshAddress()));
    expect(tries.map((res) => res.statusCode)).toEqual([400, 400, 400, 400, 400, 429]);
    expect(tries[5].json()).toEqual({ message: 'Too many requests, retry in 1 hour', code: 'RATE_LIMITED' });
    expect(waitOf(tries[5])).toBe(3600);
    expect(redeemPromoCode).toHaveBeenCalledTimes(5);
    expect(lines('rate_limited')).toEqual([{ rule: 'redeem_user', userId: person }]);
  });

  it('redeem without a session is a 401, and nothing is counted', async () => {
    const from = store.calls.length;
    const res = await redeem({}, freshAddress());
    expect(res.statusCode).toBe(401);
    expect(store.calls).toHaveLength(from);
    expect(redeemPromoCode).not.toHaveBeenCalled();
  });

  it('a refused submission costs nothing, and the neighbour behind the same address still gets through', async () => {
    const video = {
      id: 1,
      userId: 7,
      videoUrl: 'https://youtu.be/dQw4w9WgXcQ',
      videoId: 'dQw4w9WgXcQ',
      title: 'Aula',
      thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
      duration: 600,
      status: 'pending',
      correlationId: 'vid_1',
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    mocked(createVideoWithCredits).mockResolvedValue({ ok: true, video, created: true });
    const address = freshAddress();
    const post = (userId: number) =>
      a.inject({
        method: 'POST',
        url: '/video',
        remoteAddress: address,
        headers: as(userId),
        payload: { videoUrl: video.videoUrl },
      });

    const person = freshPerson();
    for (let n = 0; n < 10; n++) expect((await post(person)).statusCode).toBe(201);
    expect(claimForTranscription).toHaveBeenCalledTimes(10);

    mocked(claimForTranscription).mockClear();
    const refused = await post(person);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual({ message: 'Too many requests, retry in 1 minute', code: 'RATE_LIMITED' });
    expect(createVideoWithCredits).toHaveBeenCalledTimes(10);
    expect(claimForTranscription).not.toHaveBeenCalled();
    expect(lines('rate_limited')).toEqual([{ rule: 'video_user', userId: person }]);

    expect((await post(freshPerson())).statusCode).toBe(201);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('refresh', () => {
  const refresh = (app: FastifyInstance, remoteAddress: string, token?: string) =>
    app.inject({
      method: 'POST',
      url: '/auth/refresh',
      remoteAddress,
      ...(token && { cookies: { refresh_token: token } }),
    });

  // 60 and 41, so that neither instance's in-memory guard (also 100 a minute per address) is what answers.
  it('is counted across instances when the cookie came, and a refusal is a 429, never the 401 of a dead session', async () => {
    mocked(rotateRefreshToken).mockResolvedValue(null);
    const address = freshAddress();
    const statuses = [];
    for (let n = 0; n < 60; n++) statuses.push((await refresh(a, address, 'dead')).statusCode);
    let last;
    for (let n = 0; n < 41; n++) {
      last = await refresh(b, address, 'dead');
      statuses.push(last.statusCode);
    }

    expect(statuses.slice(0, 100)).toEqual(Array(100).fill(401));
    expect(last.statusCode).toBe(429);
    expect(last.json().code).toBe('RATE_LIMITED');
    expect(waitOf(last)).toBe(60);
    expect(rotateRefreshToken).toHaveBeenCalledTimes(100);
  });

  it('without the cookie it is the 401 of the handler, and the store is never asked', async () => {
    const from = store.calls.length;
    const address = freshAddress();
    for (let n = 0; n < 3; n++) expect((await refresh(a, address)).statusCode).toBe(401);
    expect(store.calls).toHaveLength(from);
    expect(rotateRefreshToken).not.toHaveBeenCalled();
  });
});

describe('every route of the table asks for its rule', () => {
  const person = freshPerson();
  const admin = { userId: 1, amount: 5, description: 'abc' };
  const TABLE: Array<
    [string, string, string[], { payload?: object; signedIn?: boolean; cookie?: boolean | Record<string, string> }]
  > = [
    ['POST', '/auth/signup', ['signup_ip'], { payload: { email: 'new@example.com', password: 'abcdef1' } }],
    // The cookie of a sign-in in progress, under either of its names (it depends on FRONTEND_URL).
    [
      'GET',
      '/auth/callback/google?code=c',
      ['oauth_callback_ip'],
      { cookie: { sv_oauth: 'a.b', '__Host-sv_oauth': 'a.b' } },
    ],
    ['POST', '/auth/refresh', ['refresh_ip'], { cookie: true }],
    ['POST', '/video', ['video_user'], { signedIn: true, payload: { videoUrl: 'https://youtu.be/dQw4w9WgXcQ' } }],
    ['POST', '/credits/redeem', ['redeem_user'], { signedIn: true, payload: { code: 'WELCOME' } }],
    ['POST', '/shared/aB3dE5gH7jK9mN1p/report', ['report_ip'], { payload: { reason: 'other', message: 'mine' } }],
    ['POST', '/video/1/share', ['share_user'], { signedIn: true }],
    ['DELETE', '/video/1/share', ['share_user'], { signedIn: true }],
    ['GET', '/user/me/export', ['export_user'], { signedIn: true }],
    ['DELETE', '/user/me', ['delete_user'], { signedIn: true, payload: { confirm: 'a@example.com' } }],
    ['POST', '/credits/admin/grant', ['admin_ip'], { payload: admin }],
    ['POST', '/credits/admin/deduct', ['admin_ip'], { payload: admin }],
    ['POST', '/credits/admin/promo', ['admin_ip'], { payload: { code: 'X', credits: 5 } }],
    ['GET', '/credits/admin/promos', ['admin_ip'], {}],
  ];
  const address = freshAddress();
  const seen: Record<string, string> = {};

  it.each(TABLE)('%s %s', async (method, url, rules, { payload, signedIn, cookie }) => {
    findByEmail.mockResolvedValue({ id: 1, email: 'new@example.com' });
    mocked(createVideoWithCredits).mockResolvedValue({ ok: false, code: 'UNSUPPORTED_URL', message: 'm' });
    mocked(redeemPromoCode).mockResolvedValue({ success: false, statusCode: 400, message: 'Invalid promo code' });
    mocked(rotateRefreshToken).mockResolvedValue(null);
    const from = store.calls.length;

    const res = await a.inject({
      method: method as 'GET' | 'POST' | 'DELETE',
      url,
      remoteAddress: address,
      ...(payload && { payload }),
      ...(signedIn && { headers: as(person) }),
      ...(cookie && { cookies: cookie === true ? { refresh_token: 'dead' } : cookie }),
    });

    expect([429, 503]).not.toContain(res.statusCode);
    const calls = store.calls.slice(from);
    expect(calls).toHaveLength(1);
    expect(calls[0].map(({ key }) => key.split(':')[0])).toEqual(rules);
    seen[`${method} ${url}`] = calls[0][0].key;
  });

  it('opening and closing a link are one bucket, and so are the four admin routes', () => {
    expect(seen['POST /video/1/share']).toBe(seen['DELETE /video/1/share']);
    expect(
      new Set(Object.entries(seen).filter(([route]) => route.includes('/admin/')).map(([, key]) => key)).size
    ).toBe(1);
  });

  it.each([
    ['GET', '/'],
    ['GET', '/healthcheck'],
    ['GET', '/auth/oauth/google'],
    // No sign-in in progress in this browser: any page can ask for this address, so it is not counted.
    ['GET', '/auth/callback/google?code=c'],
    ['POST', '/auth/logout'],
    ['GET', '/video/1/status'],
    ['GET', '/shared/aB3dE5gH7jK9mN1p'],
    ['POST', '/credits/claim/github'],
    ['GET', '/internal/cron/expire-promos'],
  ] as const)('%s %s writes no row', async (method, url) => {
    const from = store.calls.length;
    await a.inject({ method, url, remoteAddress: address, headers: as(person) });
    expect(store.calls).toHaveLength(from);
  });
});

describe('when the store fails', () => {
  const failing = async (error?: Error) => {
    const own = new MemoryRateLimitStore();
    own.failure = 'throws';
    if (error) own.error = error;
    return { own, app: await server(own) };
  };
  const unavailable = (res: { statusCode: number; headers: Record<string, unknown>; json: () => unknown }) => {
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.json()).toEqual({ message: 'Service temporarily unavailable', code: 'RATE_LIMIT_UNAVAILABLE' });
  };

  it('a login still reaches its handler', async () => {
    const { app } = await failing();
    expect((await login(app, freshAddress(), 'down@example.com')).statusCode).toBe(401);
    expect(findByEmail).toHaveBeenCalledTimes(1);
    expect(lines('rate_limit_store_error')).toEqual([{ reason: 'error' }]);
  });

  it('redeem is refused with a 503 before its handler', async () => {
    const { app } = await failing();
    unavailable(
      await app.inject({
        method: 'POST',
        url: '/credits/redeem',
        remoteAddress: freshAddress(),
        headers: as(freshPerson()),
        payload: { code: 'WELCOME' },
      })
    );
    expect(redeemPromoCode).not.toHaveBeenCalled();
    expect(lines('rate_limit_store_error')).toEqual([{ reason: 'error' }]);
  });

  it('so is an admin grant, which would otherwise answer 401 without the hash', async () => {
    const { app } = await failing();
    unavailable(
      await app.inject({
        method: 'POST',
        url: '/credits/admin/grant',
        remoteAddress: freshAddress(),
        payload: { userId: 1, amount: 5, description: 'abc' },
      })
    );
  });

  it('one line for the whole rest, with the code of the error and nothing else of it', async () => {
    const { app, own } = await failing(
      Object.assign(new Error('relation "rate_limit_hits" does not exist'), { code: '42P01' })
    );
    const address = freshAddress();
    for (let n = 0; n < 3; n++) await login(app, address, 'down@example.com');
    await app.inject({ method: 'POST', url: '/credits/admin/grant', remoteAddress: address, payload: { userId: 1, amount: 5, description: 'abc' } });

    expect(own.calls).toHaveLength(1);
    expect(warn.mock.calls).toEqual([[{ reason: 'error', errorCode: '42P01' }, 'rate_limit_store_error']]);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain('relation');
    expect(logged).not.toContain(address);
    expect(logged).not.toContain('example.com');
    expect(logged).not.toContain(own.keys[0].split(':')[1]);
  });
});
