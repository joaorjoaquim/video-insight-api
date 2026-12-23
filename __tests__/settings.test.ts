import './helpers/safe-env';

jest.mock('../src/config/db.config', () => ({
  connectionSource: { query: jest.fn() },
}));
jest.mock('../src/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

type Limits = typeof import('../src/config/pipeline-limits');
type Settings = typeof import('../src/lib/settings');

const mocked = (fn: unknown) => fn as jest.Mock;
const ENV = [
  'GEMINI_DAILY_MINUTES_CAP',
  'GEMINI_USER_DAILY_MINUTES',
  'ANALYSIS_DAILY_CAP',
  'ANALYSIS_USER_DAILY_CAP',
  'MAX_VIDEO_MINUTES',
  'CAPTIONS_ENABLED',
  'PAID_FALLBACK_ENABLED',
];

/** The modules keep what they last read: each case starts from a fresh instance, as a new function does. */
function fresh() {
  jest.resetModules();
  const limits: Limits = require('../src/config/pipeline-limits');
  const settings: Settings = require('../src/lib/settings');
  const { connectionSource } = require('../src/config/db.config');
  const logger = require('../src/config/logger').default;
  return { limits, settings, query: mocked(connectionSource.query), logger };
}
const rows = (values: Record<string, string>) =>
  Object.entries(values).map(([key, value]) => ({ key, value }));

beforeEach(() => {
  for (const name of ENV) delete process.env[name];
});

describe('limits and switches', () => {
  it('come from the override, then the environment, then the default', () => {
    const { limits } = fresh();
    expect(limits.dailyCapMinutes()).toBe(120);
    process.env.GEMINI_DAILY_MINUTES_CAP = '60';
    expect(limits.dailyCapMinutes()).toBe(60);
    expect(limits.setOverrides({ GEMINI_DAILY_MINUTES_CAP: '0' })).toEqual([]);
    expect(limits.dailyCapMinutes()).toBe(0);
    limits.setOverrides({});
    expect(limits.dailyCapMinutes()).toBe(60);
  });

  it('each of the four limits and the two switches can be overridden', () => {
    const { limits } = fresh();
    limits.setOverrides({
      GEMINI_DAILY_MINUTES_CAP: '1',
      GEMINI_USER_DAILY_MINUTES: '2',
      ANALYSIS_DAILY_CAP: '3',
      ANALYSIS_USER_DAILY_CAP: '4',
      CAPTIONS_ENABLED: 'false',
      PAID_FALLBACK_ENABLED: 'false',
    });
    expect([
      limits.dailyCapMinutes(),
      limits.userDailyMinutes(),
      limits.dailyAnalyses(),
      limits.userDailyAnalyses(),
      limits.captionsEnabled(),
      limits.paidFallbackEnabled(),
    ]).toEqual([1, 2, 3, 4, false, false]);
  });

  it('are on and at their defaults when nothing says otherwise', () => {
    const { limits } = fresh();
    expect([
      limits.userDailyMinutes(),
      limits.dailyAnalyses(),
      limits.userDailyAnalyses(),
      limits.maxVideoMinutes(),
      limits.captionsEnabled(),
      limits.paidFallbackEnabled(),
    ]).toEqual([90, 150, 20, 90, true, true]);
  });

  it('ignore a malformed value, or one above its ceiling, for that name only', () => {
    const { limits } = fresh();
    const ignored = limits.setOverrides({
      GEMINI_DAILY_MINUTES_CAP: '-5',
      GEMINI_USER_DAILY_MINUTES: '1441',
      ANALYSIS_DAILY_CAP: 'abc',
      ANALYSIS_USER_DAILY_CAP: '7',
      CAPTIONS_ENABLED: 'no',
      PAID_FALLBACK_ENABLED: '',
    });
    expect(ignored.sort()).toEqual([
      'ANALYSIS_DAILY_CAP',
      'CAPTIONS_ENABLED',
      'GEMINI_DAILY_MINUTES_CAP',
      'GEMINI_USER_DAILY_MINUTES',
      'PAID_FALLBACK_ENABLED',
    ]);
    expect(limits.dailyCapMinutes()).toBe(120);
    expect(limits.userDailyMinutes()).toBe(90);
    expect(limits.dailyAnalyses()).toBe(150);
    expect(limits.userDailyAnalyses()).toBe(7);
    expect(limits.captionsEnabled()).toBe(true);
    expect(limits.paidFallbackEnabled()).toBe(true);
  });

  it('never take the longest video, or a name outside the list, from an override', () => {
    const { limits } = fresh();
    const ignored = limits.setOverrides({
      MAX_VIDEO_MINUTES: '5',
      JWT_SECRET: 'x',
      toString: '1',
      constructor: '1',
    });
    expect(ignored.sort()).toEqual(['JWT_SECRET', 'MAX_VIDEO_MINUTES', 'constructor', 'toString']);
    expect(limits.maxVideoMinutes()).toBe(90);
  });

  it.each([
    ['false', false],
    [' False ', false],
    ['true', true],
    ['0', true],
    ['', true],
  ])('a switch set to "%s" in the environment is on: %s', (value, isOn) => {
    const { limits } = fresh();
    process.env.PAID_FALLBACK_ENABLED = value;
    process.env.CAPTIONS_ENABLED = value;
    expect(limits.paidFallbackEnabled()).toBe(isOn);
    expect(limits.captionsEnabled()).toBe(isOn);
  });
});

describe('refreshSettings', () => {
  it('reads the table at most once in 30 s', async () => {
    const { limits, settings, query } = fresh();
    query.mockResolvedValue(rows({ GEMINI_DAILY_MINUTES_CAP: '0' }));
    await settings.refreshSettings(1_000_000);
    expect(limits.dailyCapMinutes()).toBe(0);
    query.mockResolvedValue([]);
    await settings.refreshSettings(1_029_999);
    expect(query).toHaveBeenCalledTimes(1);
    expect(limits.dailyCapMinutes()).toBe(0);
    await settings.refreshSettings(1_030_000);
    expect(query).toHaveBeenCalledTimes(2);
    expect(limits.dailyCapMinutes()).toBe(120);
  });

  it('shares one read between calls made at the same time', async () => {
    const { settings, query } = fresh();
    query.mockResolvedValue([]);
    await Promise.all([
      settings.refreshSettings(1_000_000),
      settings.refreshSettings(1_000_000),
      settings.refreshSettings(1_050_000),
    ]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('keeps what it had when the read fails, and waits before trying again', async () => {
    const { limits, settings, query, logger } = fresh();
    query.mockResolvedValueOnce(rows({ ANALYSIS_DAILY_CAP: '0' }));
    await settings.refreshSettings(1_000_000);
    query.mockRejectedValue(
      Object.assign(new Error('connection lost'), { query: 'SELECT', parameters: ['secret'] })
    );
    await expect(settings.refreshSettings(1_031_000)).resolves.toBeUndefined();
    expect(limits.dailyAnalyses()).toBe(0);
    await settings.refreshSettings(1_032_000);
    expect(query).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith(
      { errorMessage: 'connection lost' },
      'settings_read_failed'
    );
  });

  it('gives up on a database that does not answer in 3 s, and frees the next call', async () => {
    jest.useFakeTimers();
    try {
      const { limits, settings, query, logger } = fresh();
      query.mockReturnValueOnce(new Promise(() => {}));
      const waiting = settings.refreshSettings(1_000_000);
      await jest.advanceTimersByTimeAsync(3_000);
      await expect(waiting).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalledWith(
        { errorMessage: 'no answer in 3000 ms' },
        'settings_read_failed'
      );
      query.mockResolvedValueOnce(rows({ GEMINI_DAILY_MINUTES_CAP: '5' }));
      await settings.refreshSettings(1_031_000);
      expect(limits.dailyCapMinutes()).toBe(5);
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores rows without a key and names outside the list, and logs keys only', async () => {
    const { limits, settings, query, logger } = fresh();
    query.mockResolvedValue([
      { covered: 0, seconds: 0 },
      { key: 'JWT_SECRET', value: 'never-read' },
      { key: 'ANALYSIS_DAILY_CAP', value: 'abc' },
      { key: 'ANALYSIS_USER_DAILY_CAP', value: '3' },
    ]);
    await settings.refreshSettings(1_000_000);
    expect(limits.userDailyAnalyses()).toBe(3);
    expect(limits.dailyAnalyses()).toBe(150);
    const logged = JSON.stringify(mocked(logger.warn).mock.calls);
    expect(logged).toContain('JWT_SECRET');
    expect(logged).toContain('ANALYSIS_DAILY_CAP');
    expect(logged).not.toContain('never-read');
    expect(logged).not.toContain('abc');
  });
});
