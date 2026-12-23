import { connectionSource } from '../config/db.config';
import logger from '../config/logger';
import { setOverrides } from '../config/pipeline-limits';

const MAX_AGE_MS = 30_000;
// Every pipeline step waits for this read, with its row already claimed: a database that does not answer must not
// hold them all.
const READ_LIMIT_MS = 3_000;
let lastReadAt = Number.NEGATIVE_INFINITY;
let reading: Promise<void> | null = null;

/**
 * Brings the limits and switches of the table `settings` into this instance, so the owner changes one without a
 * deploy. At most one read in 30 s, shared by whoever asks meanwhile. It never throws: a read that fails keeps what
 * the instance had (the environment, on a fresh one) and waits the same 30 s before trying again.
 */
export function refreshSettings(now = Date.now()): Promise<void> {
  if (reading) return reading;
  if (now - lastReadAt < MAX_AGE_MS) return Promise.resolve();

  lastReadAt = now;
  reading = read().finally(() => {
    reading = null;
  });
  return reading;
}

function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer in ${READ_LIMIT_MS} ms`)),
      READ_LIMIT_MS
    );
  });
  // Abandoned after the limit: its late failure has nobody left to tell.
  work.catch(() => {});
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function read(): Promise<void> {
  try {
    const rows: Array<{ key?: unknown; value?: unknown }> = await inTime(
      connectionSource.query('SELECT key, value FROM settings')
    );
    const values: Record<string, string> = {};
    for (const { key, value } of rows) {
      if (typeof key === 'string' && typeof value === 'string') {
        values[key] = value;
      }
    }
    // The key only: a value may be anything somebody typed into the table.
    for (const key of setOverrides(values)) {
      logger.warn({ key }, 'settings_value_ignored');
    }
  } catch (error) {
    logger.error(
      { errorMessage: error instanceof Error ? error.message : String(error) },
      'settings_read_failed'
    );
  }
}
