import './helpers/safe-env';
import { readFileSync } from 'fs';
import path from 'path';

jest.mock('../src/config/db.config', () => ({
  WriteDataSource: { transaction: jest.fn(), query: jest.fn() },
}));
jest.mock('../src/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));
jest.mock('../src/repositories/video.repository', () => ({
  VideoRepository: {},
}));
jest.mock('../src/services/account.service', () => ({
  deleteLeftovers: jest.fn(),
  deleteOldEvents: jest.fn(),
}));
jest.mock('../src/services/auth.service', () => ({
  deleteExpiredSessions: jest.fn(),
}));
jest.mock('../src/services/promo.service', () => ({
  expirePromoCodes: jest.fn(),
}));
jest.mock('../src/services/share.service', () => ({
  deleteOldReports: jest.fn(),
}));
jest.mock('../src/lib/ledger', () => ({ addCredits: jest.fn() }));
jest.mock('../src/lib/rate-limit-store', () => ({
  deleteExpiredRateLimits: jest.fn(),
}));
jest.mock('../src/lib/claim-video', () => ({
  ...jest.requireActual('../src/lib/claim-video'),
  findDead: jest.fn(),
  findWaiting: jest.fn(),
}));
jest.mock('../src/services/video-pipeline.service', () => ({
  reapVideo: jest.fn(),
  startAnalysis: jest.fn(),
}));
jest.mock('../src/services/video-read.service', () => ({
  getVideoState: jest.fn(),
}));

import logger from '../src/config/logger';
import * as claims from '../src/lib/claim-video';
import { sweepAbandonedVideos } from '../src/services/cron.service';
import { reapVideo, startAnalysis } from '../src/services/video-pipeline.service';
import { getVideoState } from '../src/services/video-read.service';

const mocked = (fn: unknown) => fn as jest.Mock;
const NOTHING = { dead: 0, reaped: 0, analyzed: 0, failed: 0, left: 0, errors: 0 };
/** What the status says after each analysis, in the order they run. */
const analysesEnd = (...statuses: string[]) => {
  for (const status of statuses) mocked(getVideoState).mockResolvedValueOnce({ status });
};

beforeEach(() => {
  jest.resetAllMocks();
  mocked(claims.findDead).mockResolvedValue([]);
  mocked(claims.findWaiting).mockResolvedValue([]);
  mocked(reapVideo).mockResolvedValue(true);
  mocked(startAnalysis).mockResolvedValue(true);
  mocked(getVideoState).mockResolvedValue({ status: 'completed' });
});
afterEach(() => jest.restoreAllMocks());

describe('the daily sweep', () => {
  it('settles what is dead and counts what somebody else settled first', async () => {
    mocked(claims.findDead).mockResolvedValue([1, 2, 3]);
    mocked(reapVideo).mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await sweepAbandonedVideos()).toEqual({ ...NOTHING, dead: 3, reaped: 2, left: 1 });
    expect(mocked(reapVideo).mock.calls).toEqual([[1], [2], [3]]);
    expect(claims.findDead).toHaveBeenCalledWith(50);
  });

  it('finishes two waiting analyses at most, after the dead, oldest first', async () => {
    mocked(claims.findDead).mockResolvedValue([9]);
    mocked(claims.findWaiting).mockResolvedValue([4, 5, 6]);
    expect(await sweepAbandonedVideos()).toEqual({ ...NOTHING, dead: 1, reaped: 1, analyzed: 2, left: 1 });
    expect(mocked(startAnalysis).mock.calls).toEqual([[4], [5]]);
    expect(mocked(reapVideo).mock.invocationCallOrder[0]).toBeLessThan(
      mocked(startAnalysis).mock.invocationCallOrder[0]
    );
    expect(claims.findWaiting).toHaveBeenCalledWith(10);
  });

  it('a claim somebody else won is not one of the two', async () => {
    mocked(claims.findWaiting).mockResolvedValue([4, 5, 6]);
    mocked(startAnalysis).mockResolvedValueOnce(false).mockResolvedValue(true);
    expect(await sweepAbandonedVideos()).toEqual({ ...NOTHING, analyzed: 2, left: 1 });
    expect(startAnalysis).toHaveBeenCalledTimes(3);
  });

  it('starts no analysis after one that failed', async () => {
    mocked(claims.findWaiting).mockResolvedValue([4, 5, 6]);
    analysesEnd('failed');
    expect(await sweepAbandonedVideos()).toEqual({ ...NOTHING, failed: 1, left: 2 });
    expect(startAnalysis).toHaveBeenCalledTimes(1);
  });

  it('a video still unfinished after its analysis returned is left', async () => {
    mocked(claims.findWaiting).mockResolvedValue([4, 5]);
    analysesEnd('transcribing', 'completed');
    expect(await sweepAbandonedVideos()).toEqual({ ...NOTHING, analyzed: 1, left: 1 });
  });

  it('starts no analysis 100 s into the run', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    mocked(claims.findWaiting).mockResolvedValue([4, 5]);
    mocked(startAnalysis).mockImplementation(async () => {
      now += 100_000;
      return true;
    });
    expect(await sweepAbandonedVideos()).toEqual({ ...NOTHING, analyzed: 1, left: 1 });
    expect(startAnalysis).toHaveBeenCalledTimes(1);
  });

  it('a video that throws does not stop the others, and the run is reported as failed', async () => {
    mocked(claims.findDead).mockResolvedValue([1, 2]);
    mocked(claims.findWaiting).mockResolvedValue([4]);
    mocked(reapVideo).mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce(true);
    await expect(sweepAbandonedVideos()).rejects.toThrow('1 video(s) not settled');
    expect(reapVideo).toHaveBeenCalledTimes(2);
    expect(startAnalysis).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ videoId: 1 }),
      'cron_sweep_video_error'
    );
    expect(logger.info).toHaveBeenCalledWith(
      { dead: 2, reaped: 1, analyzed: 1, failed: 0, left: 0, errors: 1, isFull: false },
      'cron_sweep_videos_done'
    );
  });

  it('an analysis that throws ends the analyses of that run', async () => {
    mocked(claims.findWaiting).mockResolvedValue([4, 5]);
    mocked(startAnalysis).mockRejectedValueOnce(new Error('connection lost'));
    await expect(sweepAbandonedVideos()).rejects.toThrow('1 video(s) not settled');
    expect(startAnalysis).toHaveBeenCalledTimes(1);
  });

  it('says when the list of the dead was full', async () => {
    mocked(claims.findDead).mockResolvedValue(Array.from({ length: 50 }, (_, i) => i + 1));
    await sweepAbandonedVideos();
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ dead: 50, isFull: true }),
      'cron_sweep_videos_done'
    );
  });

  it('logs ids and counts only', async () => {
    mocked(claims.findDead).mockResolvedValue([1, 2]);
    mocked(claims.findWaiting).mockResolvedValue([4]);
    // A database error carries the statement and its values, which may be a person's transcript.
    const databaseError = Object.assign(new Error('duplicate key'), {
      name: 'QueryFailedError',
      query: 'UPDATE videos SET dashboard = $1',
      parameters: ['a whole transcript'],
    });
    mocked(reapVideo).mockRejectedValueOnce(databaseError).mockResolvedValueOnce(true);
    await sweepAbandonedVideos().catch(() => {});
    expect(logger.error).toHaveBeenCalledWith(
      { videoId: 1, errorName: 'QueryFailedError', errorMessage: 'duplicate key' },
      'cron_sweep_video_error'
    );
    const allowed = ['videoId', 'outcome', 'errorName', 'errorMessage', 'isFull', ...Object.keys(NOTHING)];
    const logged = [...mocked(logger.info).mock.calls, ...mocked(logger.error).mock.calls]
      .map(([first]) => first)
      .filter((first) => typeof first === 'object');
    expect(logged.length).toBeGreaterThan(3);
    for (const entry of logged) {
      expect(Object.keys(entry).filter((key) => !allowed.includes(key))).toEqual([]);
    }
  });
});

describe('when a video is dead', () => {
  it('is no sooner than a function can die', () => {
    const vercel = JSON.parse(
      readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8')
    );
    const { STALE_AFTER_SECONDS, STALE_WITH_JOB_SECONDS } = jest.requireActual(
      '../src/lib/claim-video'
    );
    expect(STALE_AFTER_SECONDS).toBeGreaterThanOrEqual(
      vercel.builds[0].config.maxDuration + 60
    );
    expect(STALE_WITH_JOB_SECONDS).toBeGreaterThan(STALE_AFTER_SECONDS);
  });
});
