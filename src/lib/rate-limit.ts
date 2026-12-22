import { createHmac } from 'crypto';
import { isIP } from 'net';
import { requireJwtSecret } from '../config/jwt-secret';
import {
  RATE_LIMITS,
  type RateLimitRule,
  type RuleName,
} from '../config/rate-limits';

export interface RateLimitStore {
  hit(
    entries: { key: string; windowSeconds: number }[]
  ): Promise<{ key: string; hits: number; retryAfterSeconds: number }[]>;
}

export type LimiterOutcome =
  | { outcome: 'pass' }
  | {
      outcome: 'limited';
      rules: RuleName[];
      retryAfterSeconds: number;
      fromMemory: boolean;
    }
  | { outcome: 'unavailable' };

export interface LimiterOptions {
  now?: () => number;
  timeoutMs?: number;
  onStoreError?: (info: {
    reason: 'timeout' | 'error';
    errorCode?: string;
  }) => void;
}

const STORE_REST_MS = 30_000;
const MEMORY_MAX_KEYS = 10_000;

/**
 * What an address counts as: itself for IPv4, its /64 for IPv6. One home or one phone holds a whole /64, so by full
 * address a single client would have 2^64 buckets.
 */
export function ipSubject(ip: string): string {
  if (typeof ip !== 'string') return 'unknown';
  const address = ip.split('%')[0];

  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped && isIP(mapped[1]) === 4) return mapped[1];
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6) return 'unknown';

  const [head, tail = ''] = address.split('::');
  const before = head ? head.split(':') : [];
  const after = tail ? tail.split(':') : [];
  // An IPv4 tail (64:ff9b::192.0.2.1) is one piece of text and two groups.
  const written = before.length + after.length + (tail.includes('.') ? 1 : 0);
  const zeros = address.includes('::') ? Math.max(0, 8 - written) : 0;
  const network = [...before, ...Array<string>(zeros).fill('0'), ...after]
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16));
  return `${network.join(':')}::/64`;
}

const SUBJECT: Record<
  RateLimitRule['subject'],
  (raw: string | number) => string
> = {
  ip: (raw) => ipSubject(String(raw)),
  user: (raw) => String(raw),
  email: (raw) => String(raw).trim().toLowerCase(),
};

let keyMaterial: Buffer | undefined;

/**
 * The name of a counter: the rule and a keyed hash of who it counts, so the table never holds an address, an e-mail or
 * a user id. A plain hash of an IPv4 could be reversed by trying all of them. A key of its own, derived at the first
 * use and not at import: src/api/index.ts answers 503 for a bad secret before anything here runs.
 */
export function rateLimitKey(
  rule: RuleName,
  kind: RateLimitRule['subject'],
  subject: string | number
): string {
  if (!keyMaterial) {
    keyMaterial = createHmac('sha256', requireJwtSecret())
      .update('rate-limit')
      .digest();
  }
  const digest = createHmac('sha256', keyMaterial)
    .update(`${kind}:${SUBJECT[kind](subject)}`)
    .digest('hex');
  return `${rule}:${digest.slice(0, 32)}`;
}

/** The web reads the wait from this text (CORS hides Retry-After): "retry in <n> <second|minute|hour>[s]". */
export function waitText(seconds: number): string {
  const [amount, unit] =
    seconds < 60
      ? [seconds, 'second']
      : seconds < 3600
        ? [Math.ceil(seconds / 60), 'minute']
        : [Math.ceil(seconds / 3600), 'hour'];
  return `${amount} ${unit}${amount === 1 ? '' : 's'}`;
}

class StoreTimeout extends Error {}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StoreTimeout()), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function createLimiter(
  store: RateLimitStore,
  { now = Date.now, timeoutMs = 1500, onStoreError }: LimiterOptions = {}
) {
  const blockedUntil = new Map<string, number>();
  let restingUntil = 0;
  let restEndedEarlyAt = -Infinity;

  const withoutStore = (entries: { rule: RuleName }[]): LimiterOutcome =>
    entries.some(({ rule }) => RATE_LIMITS[rule].whenStoreFails === 'refuse')
      ? { outcome: 'unavailable' }
      : { outcome: 'pass' };

  return async function check(
    entries: { rule: RuleName; key: string }[]
  ): Promise<LimiterOutcome> {
    const startedAt = now();
    const remembered = entries.filter(
      ({ key }) => (blockedUntil.get(key) ?? 0) > startedAt
    );
    if (remembered.length) {
      const until = Math.max(
        ...remembered.map(({ key }) => blockedUntil.get(key) as number)
      );
      return {
        outcome: 'limited',
        rules: remembered.map(({ rule }) => rule),
        retryAfterSeconds: Math.ceil((until - startedAt) / 1000),
        fromMemory: true,
      };
    }

    if (startedAt < restingUntil) return withoutStore(entries);

    let waits: Map<string, { hits: number; retryAfterSeconds: number }>;
    let asked: ReturnType<RateLimitStore['hit']> | undefined;
    try {
      // The race does not cancel the query: an abandoned one still writes its hit when the database answers.
      asked = store.hit(
        entries.map(({ rule, key }) => ({
          key,
          windowSeconds: RATE_LIMITS[rule].windowSeconds,
        }))
      );
      const answers = await withTimeout(asked, timeoutMs);
      // Matched by key: the statement answers in key order, not in the order the keys were given.
      waits = new Map(
        (Array.isArray(answers) ? answers : []).map((answer) => [
          answer.key,
          answer,
        ])
      );
      if (
        waits.size !== entries.length ||
        entries.some(({ key }) => !waits.has(key))
      ) {
        throw new Error('The rate limit store did not answer one row per key');
      }
    } catch (error) {
      // A failure that lands while the store rests was already reported and does not extend the rest.
      if (now() >= restingUntil) {
        const rest = now() + STORE_REST_MS;
        restingUntil = rest;
        const code = (error as { code?: unknown } | undefined)?.code;
        onStoreError?.({
          reason: error instanceof StoreTimeout ? 'timeout' : 'error',
          ...(typeof code === 'string' && { errorCode: code }),
        });
        // A database waking from its sleep answers late, not never: when the abandoned query does answer, the store
        // is alive and the rest ends there, or 30 s without limits could be had by waiting for the database to sleep.
        // Once per rest length: a store that stays slow costs two slow requests in 30 s, not every one.
        if (
          error instanceof StoreTimeout &&
          rest - STORE_REST_MS - restEndedEarlyAt >= STORE_REST_MS
        ) {
          asked?.then(
            () => {
              if (restingUntil === rest) {
                restingUntil = 0;
                restEndedEarlyAt = now();
              }
            },
            () => {}
          );
        }
      }
      return withoutStore(entries);
    }

    const over = entries.filter(
      ({ rule, key }) => waits.get(key).hits > RATE_LIMITS[rule].max
    );
    if (!over.length) return { outcome: 'pass' };

    const answeredAt = now();
    for (const { key } of over) {
      if (blockedUntil.size >= MEMORY_MAX_KEYS) blockedUntil.clear();
      blockedUntil.set(
        key,
        answeredAt + waits.get(key).retryAfterSeconds * 1000
      );
    }
    return {
      outcome: 'limited',
      rules: over.map(({ rule }) => rule),
      retryAfterSeconds: Math.max(
        ...over.map(({ key }) => waits.get(key).retryAfterSeconds)
      ),
      fromMemory: false,
    };
  };
}
