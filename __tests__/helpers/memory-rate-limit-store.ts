import type { RateLimitStore } from '../../src/lib/rate-limit';

type Entry = { key: string; windowSeconds: number };

/**
 * The statement of src/lib/rate-limit-store.ts over a Map: a window starts at a key's first hit, an ended row counts
 * from 1 again, the answers come in key order. The clock stands still until a test moves it.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  now = 0;
  failure: 'rejects' | 'throws' | 'never answers' | null = null;
  error: Error = new Error('store down');
  readonly calls: Entry[][] = [];
  private readonly rows = new Map<string, { hits: number; expiresAt: number }>();

  hit(entries: Entry[]) {
    this.calls.push(entries);
    if (this.failure === 'throws') throw this.error;
    if (this.failure === 'rejects') return Promise.reject(this.error);
    if (this.failure === 'never answers') return new Promise<never>(() => {});

    const keys = entries.map(({ key }) => key);
    if (new Set(keys).size !== keys.length) {
      return Promise.reject(
        new Error('ON CONFLICT DO UPDATE command cannot affect row a second time')
      );
    }
    const answers = [...entries]
      .sort((a, b) => (a.key < b.key ? -1 : 1))
      .map(({ key, windowSeconds }) => {
        const known = this.rows.get(key);
        const row =
          known && known.expiresAt > this.now
            ? { ...known, hits: known.hits + 1 }
            : { hits: 1, expiresAt: this.now + windowSeconds * 1000 };
        this.rows.set(key, row);
        return {
          key,
          hits: row.hits,
          retryAfterSeconds: Math.max(1, Math.ceil((row.expiresAt - this.now) / 1000)),
        };
      });
    return Promise.resolve(answers);
  }

  advance(seconds: number) {
    this.now += seconds * 1000;
  }

  /** Every key the limiter sent, in order, failed calls included. */
  get keys(): string[] {
    return this.calls.flat().map(({ key }) => key);
  }

  hitsOf(rule: string): number {
    return this.keys.filter((key) => key.startsWith(`${rule}:`)).length;
  }
}
