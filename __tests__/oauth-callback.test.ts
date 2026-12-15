import './helpers/safe-env';
import type { FastifyInstance } from 'fastify';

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
    query: jest.fn(async () => []),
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

/** Presses the provider's button: what goes to the provider and what stays in the browser. */
async function begin(provider: Provider) {
  const res = await app.inject({ url: `/auth/oauth/${provider}` });
  const url = new URL(String(res.headers.location));
  const cookie = res.cookies.find(({ name }) => name === COOKIE);
  return { res, url, cookie, state: url.searchParams.get('state') ?? '' };
}

const comeBack = (
  provider: Provider,
  query: Record<string, string>,
  cookie?: string
) =>
  app.inject({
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

    expect(res.headers.location).toMatch(`${CALLBACK}?access_token=`);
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
    expect(res.headers.location).toMatch(`${CALLBACK}?access_token=`);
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
      expect(res.headers.location).toMatch(`${CALLBACK}?access_token=`);
    }
  });

  it('a list of e-mails that GitHub refuses to give is a failure, not an empty list', async () => {
    const { state, cookie } = await begin('github');
    answers(github);
    request.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    const res = await comeBack('github', { code: 'c', state }, cookie?.value);
    expect(res.headers.location).toBe(`${CALLBACK}?error=oauth_failed`);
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
