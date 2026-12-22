import './helpers/safe-env';
import { MemoryRateLimitStore } from './helpers/memory-rate-limit-store';
import {
  createLimiter,
  ipSubject,
  rateLimitKey,
  waitText,
  type RateLimitStore,
} from '../src/lib/rate-limit';
import { RATE_LIMITS, type RuleName } from '../src/config/rate-limits';

const entry = (rule: RuleName, key: string) => ({ rule, key });
const times = async <T>(n: number, run: () => Promise<T>): Promise<T[]> => {
  const seen: T[] = [];
  for (let i = 0; i < n; i++) seen.push(await run());
  return seen;
};

describe('ipSubject', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['::FFFF:203.0.113.7', '203.0.113.7'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:db8:1:2::9', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002:0000:0000:0000:0001', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['64:ff9b::192.0.2.1', '64:ff9b:0:0::/64'],
    ['', 'unknown'],
    ['not an address', 'unknown'],
    ['2001:db8:1:2::/64', 'unknown'],
  ])('%s counts as %s', (ip, subject) => {
    expect(ipSubject(ip)).toBe(subject);
  });

  it('an address that never came is unknown', () => {
    expect(ipSubject(undefined as unknown as string)).toBe('unknown');
  });
});

describe('rateLimitKey', () => {
  it('is the rule and 32 hex characters, and holds nothing of the subject', () => {
    const subjects = [
      ['login_ip', 'ip', '203.0.113.7'],
      ['login_ip', 'ip', '2001:db8:1:2::9'],
      ['login_email', 'email', 'ana@example.com'],
      ['redeem_user', 'user', 4242],
    ] as const;
    for (const [rule, kind, subject] of subjects) {
      const key = rateLimitKey(rule, kind, subject);
      expect(key).toMatch(/^[a-z_]+:[0-9a-f]{32}$/);
      expect(key.startsWith(`${rule}:`)).toBe(true);
      expect(key).not.toContain(String(subject));
      expect(key.length).toBeLessThanOrEqual(64);
    }
  });

  it('one IPv6 /64 is one key, however it is written, and so is an IPv4 that came mapped', () => {
    const home = rateLimitKey('login_ip', 'ip', '2001:db8:1:2:3:4:5:6');
    expect(rateLimitKey('login_ip', 'ip', '2001:db8:1:2::9')).toBe(home);
    expect(rateLimitKey('login_ip', 'ip', '2001:0DB8:0001:0002:0000:0000:0000:0001')).toBe(home);
    expect(rateLimitKey('login_ip', 'ip', '2001:db8:1:3::9')).not.toBe(home);
    expect(rateLimitKey('login_ip', 'ip', '::ffff:203.0.113.7')).toBe(
      rateLimitKey('login_ip', 'ip', '203.0.113.7')
    );
  });

  it('the e-mail is trimmed and lowercased', () => {
    const key = rateLimitKey('login_email', 'email', 'a@example.com');
    expect(rateLimitKey('login_email', 'email', ' A@Example.com ')).toBe(key);
    expect(rateLimitKey('login_email', 'email', 'b@example.com')).not.toBe(key);
  });

  it('a rule and a kind never share a counter with another', () => {
    const digest = (key: string) => key.split(':')[1];
    expect(rateLimitKey('login_ip', 'ip', '203.0.113.7')).not.toBe(
      rateLimitKey('login_ip_hour', 'ip', '203.0.113.7')
    );
    expect(digest(rateLimitKey('login_ip', 'ip', '203.0.113.7'))).toBe(
      digest(rateLimitKey('login_ip_hour', 'ip', '203.0.113.7'))
    );
    expect(digest(rateLimitKey('video_user', 'user', 7))).not.toBe(
      digest(rateLimitKey('video_user', 'email', '7'))
    );
  });
});

describe('waitText', () => {
  // The expression of video-insight-web/src/lib/auth/auth-error.ts: the page reads the wait from the message.
  const WEB = /retry in (\d+) (second|minute|hour)s?/;

  it.each([
    [1, '1 second'],
    [59, '59 seconds'],
    [60, '1 minute'],
    [61, '2 minutes'],
    [3599, '60 minutes'],
    [3600, '1 hour'],
    [86400, '24 hours'],
  ])('%i s is "%s", in the words the web parses', (seconds, text) => {
    expect(waitText(seconds)).toBe(text);
    const [, amount, unit] = WEB.exec(`Too many requests, retry in ${waitText(seconds)}`)!;
    expect(`${amount} ${unit}`).toBe(text.replace(/s$/, ''));
  });
});

describe('the limiter', () => {
  let store: MemoryRateLimitStore;
  let onStoreError: jest.Mock;
  let check: ReturnType<typeof createLimiter>;

  beforeEach(() => {
    store = new MemoryRateLimitStore();
    onStoreError = jest.fn();
    check = createLimiter(store, { now: () => store.now, timeoutMs: 20, onStoreError });
  });

  const login = [entry('login_ip', 'login_ip:a')];
  const redeem = [entry('redeem_user', 'redeem_user:a')];

  it('lets the maximum through and refuses the next one, with the time left of its window', async () => {
    const first = await times(10, () => check(login));
    expect(first).toEqual(Array(10).fill({ outcome: 'pass' }));
    store.advance(20);
    expect(await check(login)).toEqual({
      outcome: 'limited',
      rules: ['login_ip'],
      retryAfterSeconds: 40,
      fromMemory: false,
    });
    expect(store.calls[0]).toEqual([{ key: 'login_ip:a', windowSeconds: 60 }]);
  });

  it('once it saw a key over its limit it answers from memory, and asks again when the window ends', async () => {
    await times(11, () => check(login));
    expect(store.calls).toHaveLength(11);

    store.advance(10);
    expect(await check(login)).toEqual({
      outcome: 'limited',
      rules: ['login_ip'],
      retryAfterSeconds: 50,
      fromMemory: true,
    });
    store.advance(49);
    expect(await check(login)).toMatchObject({ retryAfterSeconds: 1, fromMemory: true });
    expect(store.calls).toHaveLength(11);

    store.advance(1);
    expect(await check(login)).toEqual({ outcome: 'pass' });
    expect(store.calls).toHaveLength(12);
  });

  it('a remembered key answers for the whole request: no rule of it is counted', async () => {
    await times(11, () => check(login));
    const withEmail = [...login, entry('login_email', 'login_email:a')];
    expect(await check(withEmail)).toMatchObject({ rules: ['login_ip'], fromMemory: true });
    expect(store.hitsOf('login_email')).toBe(0);
  });

  it('matches the answers by key, not by the order the keys were given', async () => {
    const email = entry('login_email', 'login_email:a');
    await times(10, () => check([email]));
    // The store answers in key order: login_email:a (11 hits) before login_ip:z (1 hit).
    expect(await check([entry('login_ip', 'login_ip:z'), email])).toEqual({
      outcome: 'limited',
      rules: ['login_email'],
      retryAfterSeconds: 900,
      fromMemory: false,
    });
  });

  it('two rules crossed at once: both named, in the order they came, with the longer wait', async () => {
    const both = [entry('login_ip', 'login_ip:z'), entry('login_email', 'login_email:a')];
    await times(10, () => check(both));
    expect(await check(both)).toEqual({
      outcome: 'limited',
      rules: ['login_ip', 'login_email'],
      retryAfterSeconds: 900,
      fromMemory: false,
    });

    store.advance(60);
    expect(await check(both)).toEqual({
      outcome: 'limited',
      rules: ['login_email'],
      retryAfterSeconds: 840,
      fromMemory: true,
    });
  });

  describe.each(['rejects', 'throws', 'never answers'] as const)('a store that %s', (failure) => {
    const reason = failure === 'never answers' ? 'timeout' : 'error';

    // A limiter of its own for each: the second answer of one limiter would come from the rest, not from the failure.
    it.each([
      ['only allow rules passes', login, 'pass'],
      ['a refuse rule is unavailable', redeem, 'unavailable'],
      ['an allow rule beside a refuse rule is unavailable', [...login, ...redeem], 'unavailable'],
    ] as const)('a request with %s', async (_, entries, outcome) => {
      store.failure = failure;
      expect(await check([...entries])).toEqual({ outcome });
      expect(store.calls).toHaveLength(1);
      expect(onStoreError.mock.calls).toEqual([[{ reason }]]);
    });

    it('is left alone for 30 s, reported once, and asked again after', async () => {
      store.failure = failure;
      await check(login);
      expect(store.calls).toHaveLength(1);

      store.advance(29.999);
      await check(login);
      await check(redeem);
      expect(store.calls).toHaveLength(1);
      expect(onStoreError.mock.calls).toEqual([[{ reason }]]);

      store.advance(0.001);
      await check(login);
      expect(store.calls).toHaveLength(2);
      expect(onStoreError.mock.calls).toEqual([[{ reason }], [{ reason }]]);

      store.failure = null;
      store.advance(30);
      expect(await check(redeem)).toEqual({ outcome: 'pass' });
      expect(store.calls).toHaveLength(3);
      expect(onStoreError).toHaveBeenCalledTimes(2);
    });
  });

  it('reports the code of the error and nothing else of it', async () => {
    store.failure = 'rejects';
    store.error = Object.assign(new Error('relation "rate_limit_hits" does not exist'), {
      code: '42P01',
      detail: 'private',
    });
    await check(login);
    expect(onStoreError.mock.calls).toEqual([[{ reason: 'error', errorCode: '42P01' }]]);
  });

  it.each([
    ['nothing', undefined],
    ['no row', []],
    ['the row of another key', [{ key: 'login_ip:b', hits: 1, retryAfterSeconds: 60 }]],
  ])('an answer with %s is a failure of the store', async (_, answer) => {
    const odd = { hit: jest.fn(async () => answer) } as unknown as RateLimitStore;
    const limiter = createLimiter(odd, { now: () => 0, onStoreError });
    expect(await limiter(login)).toEqual({ outcome: 'pass' });
    expect(await limiter(redeem)).toEqual({ outcome: 'unavailable' });
    expect(odd.hit).toHaveBeenCalledTimes(1);
    expect(onStoreError.mock.calls).toEqual([[{ reason: 'error' }]]);
  });

  it('a failure that lands during a rest is silent and does not extend it', async () => {
    let clock = 0;
    const fail: Array<(error: Error) => void> = [];
    const slow = {
      hit: jest.fn(() => new Promise<never>((_, reject) => fail.push(reject))),
    };
    const limiter = createLimiter(slow, { now: () => clock, onStoreError });

    const first = limiter(login);
    const second = limiter(redeem);
    expect(slow.hit).toHaveBeenCalledTimes(2);

    fail[0](new Error('down'));
    expect(await first).toEqual({ outcome: 'pass' });
    expect(onStoreError).toHaveBeenCalledTimes(1);

    clock = 20_000;
    fail[1](new Error('down'));
    expect(await second).toEqual({ outcome: 'unavailable' });
    expect(onStoreError).toHaveBeenCalledTimes(1);

    clock = 29_999;
    await limiter(login);
    expect(slow.hit).toHaveBeenCalledTimes(2);

    // Extended, the rest would last until 50 s.
    clock = 30_000;
    const third = limiter(login);
    expect(slow.hit).toHaveBeenCalledTimes(3);
    fail[2](new Error('down'));
    await third;
    expect(onStoreError).toHaveBeenCalledTimes(2);
  });

  it('a store that was only slow ends the rest when its answer arrives, once per rest length', async () => {
    let clock = 0;
    const answer: Array<() => void> = [];
    const slow = {
      hit: jest.fn(
        (entries: { key: string }[]) =>
          new Promise<{ key: string; hits: number; retryAfterSeconds: number }[]>((resolve) =>
            answer.push(() => resolve(entries.map(({ key }) => ({ key, hits: 1, retryAfterSeconds: 60 }))))
          )
      ),
    };
    const limiter = createLimiter(slow, { now: () => clock, timeoutMs: 20, onStoreError });
    const settled = () => new Promise((resolve) => setImmediate(resolve));

    // A database waking up: the first request gives up waiting and passes.
    expect(await limiter(login)).toEqual({ outcome: 'pass' });
    expect(onStoreError.mock.calls).toEqual([[{ reason: 'timeout' }]]);
    clock = 1_000;
    expect(await limiter(redeem)).toEqual({ outcome: 'unavailable' });
    expect(slow.hit).toHaveBeenCalledTimes(1);

    // Its answer arrives: the store is alive, and the next request is counted again.
    answer[0]();
    await settled();
    clock = 2_000;
    const second = limiter(login);
    expect(slow.hit).toHaveBeenCalledTimes(2);

    // Still slow: this time the rest lasts, or every request would wait for the timeout.
    expect(await second).toEqual({ outcome: 'pass' });
    answer[1]();
    await settled();
    clock = 31_999;
    await limiter(login);
    expect(slow.hit).toHaveBeenCalledTimes(2);
    clock = 32_000;
    void limiter(login);
    expect(slow.hit).toHaveBeenCalledTimes(3);
    expect(onStoreError).toHaveBeenCalledTimes(2);
  });

  it('a store that failed does not end the rest by answering later', async () => {
    let clock = 0;
    let calls = 0;
    const broken = {
      hit: jest.fn(async (entries: { key: string }[]) => {
        if (calls++ === 0) throw new Error('down');
        return entries.map(({ key }) => ({ key, hits: 1, retryAfterSeconds: 60 }));
      }),
    };
    const limiter = createLimiter(broken, { now: () => clock, onStoreError });
    expect(await limiter(login)).toEqual({ outcome: 'pass' });
    clock = 29_999;
    await limiter(login);
    expect(broken.hit).toHaveBeenCalledTimes(1);
  });

  it('clears the timer when the store answers in time', async () => {
    jest.useFakeTimers();
    try {
      const limiter = createLimiter(store, { now: () => store.now, timeoutMs: 1500 });
      expect(await limiter(login)).toEqual({ outcome: 'pass' });
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('remembers 10,000 keys at most', async () => {
    const always = {
      hit: jest.fn(async (entries: { key: string }[]) =>
        entries.map(({ key }) => ({ key, hits: 99, retryAfterSeconds: 60 }))
      ),
    };
    const limiter = createLimiter(always, { now: () => 0 });
    for (let n = 0; n < 10_000; n++) await limiter([entry('login_ip', `login_ip:${n}`)]);
    expect(await limiter([entry('login_ip', 'login_ip:0')])).toMatchObject({ fromMemory: true });

    await limiter([entry('login_ip', 'login_ip:one-more')]);
    expect(await limiter([entry('login_ip', 'login_ip:0')])).toMatchObject({ fromMemory: false });
    expect(always.hit).toHaveBeenCalledTimes(10_002);
  });

  it('the outcomes are pass, limited and unavailable, and every rule says what a failing store means', () => {
    for (const rule of Object.values(RATE_LIMITS)) {
      expect(['allow', 'refuse']).toContain(rule.whenStoreFails);
      expect(rule.max).toBeGreaterThan(0);
      expect(rule.windowSeconds).toBeGreaterThan(0);
    }
    expect(
      Object.entries(RATE_LIMITS)
        .filter(([, rule]) => rule.whenStoreFails === 'refuse')
        .map(([name]) => name)
    ).toEqual(['redeem_user', 'admin_ip']);
  });
});
