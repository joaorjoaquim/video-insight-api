import './helpers/safe-env';
import type {
  FastifyBaseLogger,
  FastifyInstance,
  InjectOptions,
  LightMyRequestResponse,
} from 'fastify';

jest.mock('../src/config/redis.config', () => ({
  initializeConnections: jest.fn(async () => {}),
  disconnectConnections: jest.fn(async () => {}),
  cacheService: undefined,
}));
jest.mock('../src/repositories/user.repository', () => ({
  UserRepository: {
    findOne: jest.fn(),
    create: jest.fn((user) => user),
  },
}));
jest.mock('../src/config/db.config', () => {
  const manager = {
    // The answer of every query here, the locked row of a sign-in included.
    query: jest.fn(async () => [
      { credits: 40, referredByCode: null, referralRewardGranted: false, referralCreditsEarned: 0 },
    ]),
    save: jest.fn(async (user) => ({ id: 9, ...user })),
  };
  return {
    ...jest.requireActual('../src/config/db.config'),
    connectionSource: {
      manager,
      getRepository: jest.fn(() => ({})),
      transaction: jest.fn((run) => run(manager)),
    },
  };
});

import { buildServer } from '../src/server';
import { connectionSource } from '../src/config/db.config';
import { UserRepository } from '../src/repositories/user.repository';
import { MemoryRateLimitStore } from './helpers/memory-rate-limit-store';

const { manager } = connectionSource;

const mocked = (fn: unknown) => fn as jest.Mock;
const request = jest.spyOn(global, 'fetch');
const CALLBACK = 'https://summaryvideos.com/auth/callback';
const COOKIE = '__Host-sv_oauth';

let app: FastifyInstance;
beforeAll(async () => {
  process.env.FRONTEND_URL = 'https://summaryvideos.com';
  for (const provider of ['GOOGLE', 'DISCORD', 'GITHUB']) {
    process.env[`${provider}_CLIENT_ID`] = `${provider}-id`;
    process.env[`${provider}_CLIENT_SECRET`] = `${provider}-secret`;
  }
  app = buildServer();
  await app.ready();
});
afterAll(async () => {
  request.mockRestore();
  await app.close();
});
beforeEach(() => {
  jest.clearAllMocks();
  request.mockReset();
  mocked(UserRepository.findOne).mockResolvedValue(null);
});

type Provider = 'google' | 'discord' | 'github';
type Server = {
  inject(options: InjectOptions): Promise<LightMyRequestResponse>;
};

/** Presses the provider's button: what goes to the provider and what stays in the browser. */
async function begin(provider: Provider, server: Server = app) {
  const res = await server.inject({ url: `/auth/oauth/${provider}` });
  const url = new URL(String(res.headers.location));
  const cookie = res.cookies.find(({ name }) => name === COOKIE);
  return { res, url, cookie, state: url.searchParams.get('state') ?? '' };
}

const comeBack = (
  provider: Provider,
  query: Record<string, string>,
  cookie?: string,
  server: Server = app
) =>
  server.inject({
    url: `/auth/callback/${provider}?${new URLSearchParams(query)}`,
    ...(cookie && { cookies: { [COOKIE]: cookie } }),
  });

const json = (body: unknown) => new Response(JSON.stringify(body));
const answers = (...bodies: unknown[]) => {
  request.mockResolvedValueOnce(json({ access_token: 'provider-token' }));
  for (const body of bodies) request.mockResolvedValueOnce(json(body));
};

/** The whole way, from the button to the answer. */
async function signIn(provider: Provider, ...profile: unknown[]) {
  const { state, cookie } = await begin(provider);
  answers(...profile);
  return comeBack(provider, { code: 'c', state }, cookie?.value);
}

const sessionCookie = (res: { cookies: Array<{ name: string }> }) =>
  res.cookies.find(({ name }) => name === 'refresh_token');

const GOOGLE = { id: 'g1', email: 'ana@example.com', verified_email: true, name: 'Ana' };

describe('starting', () => {
  it.each(['google', 'discord', 'github'] as const)(
    '%s gets a state and a challenge, new each time, kept in a cookie only this API reads',
    async (provider) => {
      const first = await begin(provider);
      const second = await begin(provider);
      expect(first.res.statusCode).toBe(302);
      expect(first.url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(first.url.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/);
      expect(first.state).toMatch(/^[\w-]{43}$/);
      expect(first.state).not.toBe(second.state);
      expect(first.cookie).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        path: '/',
        maxAge: 600,
      });
      expect(first.cookie).not.toHaveProperty('domain');
    }
  );
});

describe('coming back', () => {
  it('signs in the browser that started, proving it to the provider', async () => {
    const { state, url, cookie } = await begin('google');
    answers(GOOGLE);
    const res = await comeBack('google', { code: 'c', state }, cookie?.value);

    expect(res.headers.location).toBe(CALLBACK);
    expect(sessionCookie(res)).toBeDefined();
    const sent = new URLSearchParams(String(request.mock.calls[0][1]?.body));
    const { createHash } = jest.requireActual('crypto');
    const challenge = createHash('sha256')
      .update(sent.get('code_verifier'))
      .digest('base64url');
    expect(challenge).toBe(url.searchParams.get('code_challenge'));
    const cleared = res.cookies.find(({ name }) => name === COOKIE);
    expect(cleared).toMatchObject({ value: '', secure: true, path: '/' });
  });

  it('refuses, before asking the provider anything, what this browser did not start', async () => {
    const mine = await begin('google');
    const theirs = await begin('google');
    const query = { code: 'c', state: mine.state };
    const value = mine.cookie!.value;
    const broken = value.slice(0, -1) + (value.endsWith('A') ? 'B' : 'A');

    const refused = [
      await comeBack('google', query),
      await comeBack('google', query, theirs.cookie!.value),
      await comeBack('google', query, broken),
      await comeBack('google', query, 'garbage'),
      await comeBack('google', { code: 'c' }, value),
      await comeBack('discord', query, value),
    ];
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    refused.push(await comeBack('google', query, value));
    now.mockRestore();

    for (const res of refused) {
      expect(res.headers.location).toBe(`${CALLBACK}?error=oauth_failed`);
      expect(sessionCookie(res)).toBeUndefined();
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('an older tab that comes back late leaves the newer one its cookie', async () => {
    const older = await begin('google');
    const newer = await begin('google');
    const late = await comeBack('google', { code: 'c', state: older.state }, newer.cookie!.value);
    expect(late.headers.location).toBe(`${CALLBACK}?error=oauth_failed`);
    expect(late.cookies).toEqual([]);

    answers(GOOGLE);
    const res = await comeBack('google', { code: 'c', state: newer.state }, newer.cookie!.value);
    expect(res.headers.location).toBe(CALLBACK);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each([
    ['cancelling', { error: 'access_denied' }],
    ['an answer without a code', {}],
  ])('%s ends on our page', async (_, query) => {
    const { state, cookie } = await begin('github');
    const res = await comeBack('github', { state, ...query }, cookie?.value);
    expect(res.headers.location).toBe(`${CALLBACK}?error=oauth_failed`);
    expect(request).not.toHaveBeenCalled();
  });

  it('so do a provider that fails, an unknown provider and a repeated parameter', async () => {
    const { state, cookie } = await begin('google');
    request.mockResolvedValueOnce(new Response('{"error":"invalid_grant"}', { status: 400 }));
    const failed = await comeBack('google', { code: 'c', state }, cookie?.value);
    const unknown = await app.inject({ url: '/auth/callback/myspace?code=c' });
    const repeated = await app.inject({ url: '/auth/callback/google?code=a&code=b' });
    for (const res of [failed, unknown, repeated]) {
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe(`${CALLBACK}?error=oauth_failed`);
    }
  });
});

describe('a provider that does not answer', () => {
  it.each([
    ['the token exchange', 0],
    ['the profile request', 1],
  ])('ends on our page when %s times out', async (_name, answered) => {
    const { state, cookie } = await begin('google');
    for (let i = 0; i < answered; i++) {
      request.mockResolvedValueOnce(json({ access_token: 'provider-token' }));
    }
    request.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    const res = await comeBack('google', { code: 'c', state }, cookie?.value);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${CALLBACK}?error=oauth_failed`);
    expect(request).toHaveBeenCalledTimes(answered + 1);
    for (const [, init] of request.mock.calls) {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });
});

describe('whose account it is', () => {
  const discord = { id: 'd1', username: 'ana', email: 'ana@example.com' };
  const github = { id: 7, login: 'ana', name: null };

  it.each([
    ['discord', [{ ...discord, verified: false }]],
    ['discord', [discord]],
    ['discord', [{ ...discord, email: null, verified: true }]],
    ['google', [{ ...GOOGLE, verified_email: false }]],
    ['google', [{ ...GOOGLE, verified_email: undefined }]],
    ['github', [github, [{ email: 'ana@example.com', primary: true, verified: false }]]],
    ['github', [github, [{ email: 'ana@example.com', primary: false, verified: true }]]],
    ['github', [github, []]],
  ] as const)(
    '%s without a confirmed e-mail opens no account, not even by its address',
    async (provider, profile) => {
      const res = await signIn(provider, ...profile);
      expect(res.headers.location).toBe(`${CALLBACK}?error=email_unverified`);
      expect(sessionCookie(res)).toBeUndefined();
      expect(UserRepository.findOne).toHaveBeenCalledTimes(1);
      expect(UserRepository.findOne).not.toHaveBeenCalledWith({
        where: { email: 'ana@example.com' },
      });
      expect(manager.save).not.toHaveBeenCalled();
      expect(manager.query).not.toHaveBeenCalled();
    }
  );

  it('whoever the provider already opens gets in, confirmed or not', async () => {
    mocked(UserRepository.findOne).mockResolvedValue({ id: 3 });
    for (const res of [
      await signIn('discord', { ...discord, verified: false }),
      await signIn('github', github, []),
    ]) {
      expect(res.headers.location).toBe(CALLBACK);
    }
  });

  it('a list of e-mails that GitHub refuses to give is a failure, not an empty list', async () => {
    const { state, cookie } = await begin('github');
    answers(github);
    request.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    const res = await comeBack('github', { code: 'c', state }, cookie?.value);
    expect(res.headers.location).toBe(`${CALLBACK}?error=oauth_failed`);
  });

  it('a sign-in saves the balance of the locked row, not the one it read before', async () => {
    mocked(UserRepository.findOne)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 3, email: 'ana@example.com', credits: 40 });
    mocked(manager.query).mockImplementation(async (sql: string) => [
      { credits: sql.includes('FOR UPDATE') ? 35 : 40, referredByCode: 'abc', referralRewardGranted: true, referralCreditsEarned: 5 },
    ]);
    await signIn('google', GOOGLE);
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 3, credits: 35, referredByCode: 'abc', referralRewardGranted: true, referralCreditsEarned: 5 })
    );
    mocked(manager.query).mockImplementation(async () => [
      { credits: 40, referredByCode: null, referralRewardGranted: false, referralCreditsEarned: 0 },
    ]);
  });

  it('a confirmed e-mail joins its account, and a new one starts with 100 credits', async () => {
    mocked(UserRepository.findOne)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 3, email: 'ana@example.com', credits: 40 });
    await signIn('google', GOOGLE);
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 3, credits: 40, provider: 'google', providerId: 'g1' })
    );

    mocked(manager.save).mockClear();
    await signIn('github', github, [
      { email: 'old@example.com', primary: false, verified: true },
      { email: 'ana@example.com', primary: true, verified: true },
    ]);
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'ana@example.com',
        credits: 100,
        password: null,
        githubUsername: 'ana',
        referralCode: expect.stringMatching(/^[0-9a-f]{8}$/),
      })
    );
  });

  it('a password nobody proved goes away, with its sessions, when the owner of the e-mail arrives', async () => {
    mocked(UserRepository.findOne)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 3, email: 'ana@example.com', password: 'hash' });
    await signIn('google', GOOGLE);
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 3, password: null, provider: 'google' })
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringMatching(/SET revoked = true WHERE "userId"/),
      [3]
    );
  });

  it('a password of an account its provider already opens stays', async () => {
    mocked(UserRepository.findOne).mockResolvedValueOnce({ id: 3, password: 'hash' });
    await signIn('google', GOOGLE);
    expect(manager.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 3, password: 'hash' })
    );
  });
});

describe('too many from one address', () => {
  // A server and a store of its own: `app` counts in a store that fails at once here, so its callbacks are never
  // limited, and with a working one the callbacks of the cases above would meet this limit.
  const store = new MemoryRateLimitStore();
  const spyLogger = {
    ...Object.fromEntries(
      ['fatal', 'error', 'warn', 'info', 'debug', 'trace'].map((level) => [level, jest.fn()])
    ),
    child: () => spyLogger,
  } as Record<string, jest.Mock> & { child: () => unknown };
  let limited: FastifyInstance;
  const browser: Server = {
    inject: (options) => limited.inject({ ...options, remoteAddress: '203.0.113.20' }),
  };

  beforeAll(async () => {
    limited = buildServer({ rateLimitStore: store });
    // `oauth_error` goes through the request's own logger, made per request.
    limited.addHook('onRequest', async (request) => {
      request.log = spyLogger as unknown as FastifyBaseLogger;
    });
    await limited.ready();
  });
  afterAll(() => limited.close());

  const oauthErrors = () =>
    spyLogger.error.mock.calls.filter(([, message]) => message === 'oauth_error');

  it('the 21st sign-in in ten minutes ends on our page, with nothing asked of the provider and no error logged', async () => {
    const answered = [];
    for (let n = 1; n <= 21; n++) {
      const { state, cookie } = await begin('google', browser);
      answers(GOOGLE);
      answered.push(await comeBack('google', { code: 'c', state }, cookie?.value, browser));
    }

    for (const res of answered.slice(0, 20)) {
      expect(res.headers.location).toBe(CALLBACK);
      expect(sessionCookie(res)).toBeDefined();
    }
    const refused = answered[20];
    expect(refused.statusCode).toBe(302);
    expect(refused.headers.location).toBe(`${CALLBACK}?error=oauth_failed`);
    expect(Number(refused.headers['retry-after'])).toBe(600);
    expect(sessionCookie(refused)).toBeUndefined();

    // Two requests to the provider for each of the 20 that got in: the token and the profile.
    expect(request).toHaveBeenCalledTimes(40);
    expect(store.hitsOf('oauth_callback_ip')).toBe(21);
    expect(new Set(store.keys).size).toBe(1);
    expect(oauthErrors()).toEqual([]);

    const unknown = await browser.inject({ url: '/auth/callback/myspace?code=c' });
    expect(unknown.headers.location).toBe(`${CALLBACK}?error=oauth_failed`);
    expect(oauthErrors()).toHaveLength(1);
  });
});
