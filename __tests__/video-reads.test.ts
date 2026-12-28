import './helpers/safe-env';
import type { FastifyInstance } from 'fastify';

jest.mock('../src/config/redis.config', () => ({
  initializeConnections: jest.fn(async () => {}),
  disconnectConnections: jest.fn(async () => {}),
  cacheService: undefined,
}));
jest.mock('../src/services/share.service', () => ({
  openShareOf: jest.fn(),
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

import { buildServer } from '../src/server';
import { connectionSource } from '../src/config/db.config';
import { VideoRepository } from '../src/repositories/video.repository';
import { claimForTranscription } from '../src/lib/claim-video';
import { createVideoWithCredits } from '../src/services/submission.service';
import { getProgress, type VideoState } from '../src/services/video-read.service';
import { MemoryRateLimitStore } from './helpers/memory-rate-limit-store';

const mocked = (fn: unknown) => fn as jest.Mock;

const LONG = 'x'.repeat(5000);
// What a full row would carry, to prove the answers leave it behind even if a query brings it.
const row = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  userId: 7,
  videoUrl: 'https://youtu.be/dQw4w9WgXcQ',
  videoId: 'dQw4w9WgXcQ',
  title: 'Aula',
  thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
  duration: 600,
  status: 'completed',
  lastStage: 'ai',
  correlationId: 'vid_secret',
  downloadUrl: '/secret.mp4',
  transcription: LONG,
  dashboard: {
    summary: { text: 'Resumo', metrics: [], topics: [] },
    transcript: [{ time: '00:01', text: LONG }],
  },
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...overrides,
});

let app: FastifyInstance;
let headers: Record<string, string>;

beforeAll(async () => {
  app = buildServer({ rateLimitStore: new MemoryRateLimitStore() });
  await app.ready();
  headers = { authorization: `Bearer ${app.jwt.sign({ userId: 7, email: 'a@example.com' })}` };
});
afterAll(() => app.close());

function list(rows: unknown[]) {
  const query: Record<string, jest.Mock> = {};
  for (const step of ['select', 'where', 'andWhere', 'orderBy', 'limit', 'offset']) {
    query[step] = jest.fn(() => query);
  }
  query.getMany = jest.fn(async () => rows);
  query.getCount = jest.fn(async () => rows.length);
  mocked(VideoRepository.createQueryBuilder).mockReturnValue(query);
  return query;
}

const HEAVY = ['transcription', 'dashboard', 'downloadUrl', 'correlationId', 'lastStage'];

describe('answers of the read routes', () => {
  it('the list carries no transcript and asks for at most 100 rows', async () => {
    const query = list([row()]);
    const res = await app.inject({ url: '/video?limit=1000', headers });
    const [video] = res.json().videos;
    for (const field of HEAVY) expect(video).not.toHaveProperty(field);
    expect(video).toMatchObject({ id: 1, title: 'Aula', status: 'completed' });
    expect(query.limit).toHaveBeenCalledWith(100);
    const columns = query.select.mock.calls[0][0];
    expect(columns).not.toContain('video.transcription');
    expect(columns).not.toContain('video.dashboard');
    expect(res.headers['server-timing']).toMatch(/^app;dur=\d/);
  });

  it('the status is under 1 kB and never selects the transcript', async () => {
    mocked(VideoRepository.findOne).mockResolvedValue(row());
    const res = await app.inject({ url: '/video/1/status', headers });
    expect(res.body.length).toBeLessThan(1024);
    for (const field of HEAVY) expect(res.json()).not.toHaveProperty(field);
    expect(res.json()).toMatchObject({ status: 'completed', progress: 100 });
    expect(res.json()).not.toHaveProperty('step');
    for (const [options] of mocked(VideoRepository.findOne).mock.calls) {
      expect(options.select).not.toContain('transcription');
      expect(options.select).not.toContain('dashboard');
    }
  });

  it('a failed video says why and has no progress', async () => {
    mocked(VideoRepository.findOne).mockResolvedValue(
      row({ status: 'failed', failureCode: 'VIDEO_TOO_LONG' })
    );
    const body = (await app.inject({ url: '/video/1/status', headers })).json();
    expect(body.failureCode).toBe('VIDEO_TOO_LONG');
    expect(body).not.toHaveProperty('progress');
  });

  it.each(['NO_SPEECH', 'PROVIDER_BUSY'])(
    'the status, the list and the detail carry %s',
    async (failureCode) => {
      const failed = row({ status: 'failed', failureCode });
      mocked(VideoRepository.findOne).mockResolvedValue(failed);
      list([failed]);
      const status = await app.inject({ url: '/video/1/status', headers });
      const detail = await app.inject({ url: '/video/1', headers });
      const listed = await app.inject({ url: '/video', headers });
      expect(status.json().failureCode).toBe(failureCode);
      expect(detail.json().failureCode).toBe(failureCode);
      expect(listed.json().videos[0].failureCode).toBe(failureCode);
    }
  );

  it('the detail sends the speech once', async () => {
    mocked(VideoRepository.findOne).mockResolvedValue(row());
    const timed = (await app.inject({ url: '/video/1', headers })).json();
    expect(timed.transcript).toHaveLength(1);
    expect(timed).not.toHaveProperty('transcription');

    mocked(VideoRepository.findOne).mockResolvedValue(
      row({ dashboard: { transcript: [] } })
    );
    const plain = (await app.inject({ url: '/video/1', headers })).json();
    expect(plain.transcription).toBe(LONG);
  });

  it('sends every field of the analysis, with its version', async () => {
    const summary = { thesis: 'Tese', text: 'A\n\nB', metrics: [], topics: ['T'] };
    const insights = {
      chips: [],
      sections: [
        {
          title: 'Parte',
          icon: '',
          startSeconds: 0,
          items: [
            { text: 'Explica', label: 'Ideia', evidence: 'foi dito', startSeconds: 9 },
          ],
        },
      ],
    };
    const mindMap = {
      root: 'Tese',
      branches: [
        { label: 'Parte', startSeconds: 0, children: [{ label: 'Ideia', startSeconds: 9 }] },
      ],
    };
    const dashboard = {
      summary,
      insights,
      mindMap,
      transcript: [],
      meta: { promptVersion: 2, model: 'secret-model' },
    };
    mocked(VideoRepository.findOne).mockResolvedValue(row({ dashboard }));
    const res = await app.inject({ url: '/video/1', headers });
    expect(res.json()).toMatchObject({ summary, insights, mindMap, analysisVersion: 2 });
    expect(res.body).not.toContain('secret-model');

    mocked(VideoRepository.findOne).mockResolvedValue(row());
    const old = (await app.inject({ url: '/video/1', headers })).json();
    expect(old).not.toHaveProperty('analysisVersion');
  });

  it('keeps another user out', async () => {
    mocked(VideoRepository.findOne).mockResolvedValue(row({ userId: 8 }));
    for (const url of ['/video/1', '/video/1/status']) {
      expect((await app.inject({ url, headers })).statusCode).toBe(403);
    }
  });
});

describe('submission answers', () => {
  const post = () =>
    app.inject({
      method: 'POST',
      url: '/video',
      headers,
      payload: { videoUrl: 'https://youtu.be/dQw4w9WgXcQ' },
    });

  it.each([
    ['UNSUPPORTED_URL', 422],
    ['TOO_MANY_IN_PROGRESS', 429],
    ['INSUFFICIENT_CREDITS', 400],
  ])('%s is a %i with its code', async (code, status) => {
    mocked(createVideoWithCredits).mockResolvedValue({ ok: false, code, message: 'm' });
    const res = await post();
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ message: 'm', code });
  });

  it('starts the work only for a new video', async () => {
    const video = row({ status: 'pending' });
    mocked(createVideoWithCredits).mockResolvedValue({ ok: true, video, created: false });
    expect((await post()).statusCode).toBe(201);
    expect(claimForTranscription).not.toHaveBeenCalled();

    mocked(createVideoWithCredits).mockResolvedValue({ ok: true, video, created: true });
    expect((await post()).statusCode).toBe(201);
    expect(claimForTranscription).toHaveBeenCalledWith(1);
  });

  it('gives back a video the person already has finished, and starts nothing', async () => {
    const video = row({ status: 'completed' });
    mocked(createVideoWithCredits).mockResolvedValue({ ok: true, video, created: false });
    mocked(claimForTranscription).mockClear();
    const res = await post();
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ id: video.id, status: 'completed' });
    expect(claimForTranscription).not.toHaveBeenCalled();
  });

  it('brakes a person who keeps posting, with a code of its own', async () => {
    mocked(createVideoWithCredits).mockResolvedValue({ ok: false, code: 'UNSUPPORTED_URL', message: 'm' });
    let res = await post();
    for (let i = 0; i < 12 && res.statusCode !== 429; i++) res = await post();
    expect(res.statusCode).toBe(429);
    expect(res.json().code).toBe('RATE_LIMITED');

    // Somebody else behind the same address is not braked.
    const other = { authorization: `Bearer ${app.jwt.sign({ userId: 8, email: 'b@example.com' })}` };
    const theirs = await app.inject({
      method: 'POST',
      url: '/video',
      headers: other,
      payload: { videoUrl: 'https://youtu.be/dQw4w9WgXcQ' },
    });
    expect(theirs.statusCode).toBe(422);
  });
});

describe('getProgress', () => {
  const at = (overrides: Partial<VideoState>) =>
    getProgress(row({ status: 'transcribing', ...overrides }) as unknown as VideoState);
  const covered = (seconds: number) =>
    mocked(connectionSource.query).mockResolvedValue([{ covered: seconds, seconds }]);

  it('only moves forward from submission to the end', async () => {
    const steps: Array<[Partial<VideoState>, number]> = [
      [{ status: 'pending' }, 0],
      [{ lastStage: 'transcribe' }, 0],
      [{ lastStage: 'transcribe' }, 300],
      [{ lastStage: 'transcribe' }, 600],
      [{ lastStage: 'job' }, 600],
      [{ lastStage: 'transcribed' }, 0],
      [{ lastStage: 'ai' }, 0],
      [{ lastStage: 'ai' }, 10],
      [{ lastStage: 'ai' }, 900],
      [{ lastStage: 'reaped' }, 0],
      [{ status: 'completed' }, 0],
    ];
    const seen: number[] = [];
    for (const [state, seconds] of steps) {
      covered(seconds);
      seen.push((await at(state)).progress);
    }
    expect(seen).toEqual([3, 8, 39, 70, 70, 72, 75, 88, 95, 95, 100]);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  });

  it('a queued job shows at least 40 and unknown states 8', async () => {
    covered(0);
    expect(await at({ lastStage: 'job' })).toEqual({ step: 'transcribing', progress: 40 });
    expect(await at({ lastStage: 'http' })).toEqual({ step: 'transcribing', progress: 8 });
    expect(await at({ lastStage: null })).toEqual({ step: 'transcribing', progress: 8 });
    expect(await at({ status: 'downloaded' })).toEqual({ step: 'transcribing', progress: 8 });
    expect(await at({ lastStage: 'transcribe', duration: null })).toEqual({
      step: 'transcribing',
      progress: 8,
    });
  });
});
