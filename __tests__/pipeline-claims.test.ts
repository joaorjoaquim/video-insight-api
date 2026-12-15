import './helpers/safe-env';

const createCompletion = jest.fn();
jest.mock('openai', () => ({
  OpenAI: jest.fn(() => ({
    chat: { completions: { create: createCompletion } },
  })),
}));
jest.mock('../src/lib/log-video-event', () => ({
  logVideoEvent: jest.fn(async () => {}),
  getVideoTrace: jest.fn(),
}));
jest.mock('../src/config/db.config', () => ({
  connectionSource: {
    transaction: jest.fn(),
    getRepository: jest.fn(),
    query: jest.fn(async () => [{ covered: 0, seconds: 0 }]),
  },
}));
jest.mock('../src/repositories/video.repository', () => ({
  VideoRepository: {
    findOne: jest.fn(),
    update: jest.fn(),
    increment: jest.fn(),
    count: jest.fn(),
    createQueryBuilder: jest.fn(),
  },
}));
jest.mock('../src/repositories/user.repository', () => ({
  UserRepository: { findOne: jest.fn(async () => null), update: jest.fn() },
}));
jest.mock('../src/repositories/credit-transaction.repository', () => ({
  CreditTransactionRepository: { findOne: jest.fn(), update: jest.fn() },
}));
jest.mock('../src/services/credit.service', () => ({
  grantCreditsInternal: jest.fn(),
}));
jest.mock('../src/lib/claim-video', () => ({
  claimForTranscription: jest.fn(),
  claimForAnalysis: jest.fn(),
  claimStale: jest.fn(),
  completeVideo: jest.fn(),
  saveTranscript: jest.fn(),
  storeJob: jest.fn(),
}));
jest.mock('../src/services/transcript-providers', () => ({
  ...jest.requireActual('../src/services/transcript-providers/youtube-url'),
  assembleTranscript: jest.fn(),
  estimateDuration: jest.fn(),
  geminiTranscript: jest.fn(),
  mapVdcStatusToTranscript: jest.fn(),
  pollSupadataJob: jest.fn(),
  reserveDailyMinutes: jest.fn(),
  supadataCaptions: jest.fn(),
  vdcCheckTranscriptionStatusOnce: jest.fn(),
  vdcDownloadVideo: jest.fn(),
  vdcEnabled: jest.fn(() => false),
  vdcRequestTranscription: jest.fn(),
  youtubeOEmbed: jest.fn(),
}));

import { connectionSource } from '../src/config/db.config';
import { VideoRepository } from '../src/repositories/video.repository';
import { CreditTransactionRepository } from '../src/repositories/credit-transaction.repository';
import { logVideoEvent } from '../src/lib/log-video-event';
import { failVideo } from '../src/lib/fail-video';
import * as claims from '../src/lib/claim-video';
import * as providers from '../src/services/transcript-providers';
import {
  pollJob,
  reapVideo,
  startAnalysis,
  startVideoDownload,
} from '../src/services/video-pipeline.service';
import { processAllChunksWithRetry } from '../src/services/video-ai.service';
import { checkVideoStatusHandler } from '../src/controllers/video.controller';

const mocked = (fn: unknown) => fn as jest.Mock;

const ctx = {
  correlationId: 'vid_test',
  videoId: 1,
  userId: 7,
  videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
};

const video = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  userId: 7,
  correlationId: 'vid_test',
  videoUrl: ctx.videoUrl,
  status: 'transcribing',
  lastStage: 'transcribe',
  creditsCost: 5,
  ...overrides,
});

/** A transaction whose UPDATE affects `affected` rows; returns what was written and whether it committed. */
function ledger(affected: number, { refundFails = false } = {}) {
  const update: Record<string, jest.Mock> = {};
  for (const step of ['update', 'set', 'where', 'andWhere']) {
    update[step] = jest.fn(() => update);
  }
  update.execute = jest.fn(async () => ({ affected }));
  const state = {
    update,
    committed: false,
    insert: jest.fn(async () => {}),
    increment: jest.fn(async () => {
      if (refundFails) throw new Error('connection lost');
    }),
  };
  mocked(connectionSource.transaction).mockImplementation(
    async (run: (manager: unknown) => Promise<unknown>) => {
      const result = await run({
        createQueryBuilder: () => update,
        findOne: async () => ({ id: 9, amount: -5 }),
        insert: state.insert,
        increment: state.increment,
      });
      state.committed = true;
      return result;
    }
  );
  return state;
}

const failureCode = (state: ReturnType<typeof ledger>) =>
  state.update.set.mock.calls.map(([values]) => values.failureCode);

/** The lookup of a lecture that is already processed; returns the conditions it was asked with. */
function finishedVideo(source: unknown) {
  const query: Record<string, jest.Mock> = {};
  for (const step of ['where', 'andWhere', 'orderBy']) {
    query[step] = jest.fn(() => query);
  }
  query.getOne = jest.fn(async () => source);
  mocked(VideoRepository.createQueryBuilder).mockReturnValue(query);
  return query;
}
const noFinishedVideo = () => finishedVideo(null);

const transcript = {
  text: 'Olá',
  segments: [{ time: '00:01', text: 'Olá' }],
  provider: 'gemini',
  duration: 600,
};

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.MAX_VIDEO_MINUTES;
  mocked(VideoRepository.findOne).mockImplementation(async () => video());
  mocked(claims.claimForTranscription).mockResolvedValue(true);
  mocked(claims.claimForAnalysis).mockResolvedValue(false);
  noFinishedVideo();
  mocked(claims.completeVideo).mockResolvedValue(true);
  mocked(claims.saveTranscript).mockResolvedValue(true);
  mocked(claims.claimStale).mockResolvedValue(false);
  mocked(providers.youtubeOEmbed).mockResolvedValue({ status: 200, title: 'Aula' });
  mocked(providers.estimateDuration).mockResolvedValue({ ok: true, seconds: 600 });
  mocked(providers.reserveDailyMinutes).mockResolvedValue('ok');
  mocked(providers.geminiTranscript).mockResolvedValue({ segments: [], missing: [] });
  mocked(providers.assembleTranscript).mockReturnValue(transcript);
  mocked(providers.supadataCaptions).mockResolvedValue(null);
});

describe('step A', () => {
  it('does nothing when another request owns the video', async () => {
    mocked(claims.claimForTranscription).mockResolvedValue(false);
    await startVideoDownload(1);
    expect(providers.youtubeOEmbed).not.toHaveBeenCalled();
    expect(providers.geminiTranscript).not.toHaveBeenCalled();
    expect(logVideoEvent).not.toHaveBeenCalled();
  });

  it('saves the transcript and goes straight on to the analysis', async () => {
    await startVideoDownload(1);
    expect(claims.claimForAnalysis).toHaveBeenCalledWith(1);
    expect(claims.saveTranscript).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ provider: 'gemini', duration: 600 })
    );
    expect(createCompletion).not.toHaveBeenCalled();
    expect(providers.supadataCaptions).not.toHaveBeenCalled();
  });

  it('never refunds a saved transcript when the analysis breaks', async () => {
    mocked(claims.claimForAnalysis).mockRejectedValue(new Error('db'));
    const state = ledger(1);
    await expect(startVideoDownload(1)).rejects.toThrow('db');
    expect(state.update.set).not.toHaveBeenCalled();
  });

  it('leaves the analysis to the next poll when step A took too long', async () => {
    const now = jest.spyOn(Date, 'now');
    now.mockReturnValueOnce(0).mockReturnValue(161_000);
    await startVideoDownload(1);
    now.mockRestore();
    expect(claims.saveTranscript).toHaveBeenCalled();
    expect(claims.claimForAnalysis).not.toHaveBeenCalled();
  });

  it('reuses a lecture that is already processed', async () => {
    const query = finishedVideo({
      transcription: 'Olá',
      duration: 600,
      tokensUsed: 900,
      processingProvider: 'gemini',
      dashboard: {
        summary: { text: 'Resumo' },
        transcript: transcript.segments,
        meta: { correlationId: 'vid_other', insightsStatus: 'complete' },
      },
    });
    mocked(CreditTransactionRepository.findOne).mockResolvedValue({
      id: 9,
      amount: -5,
    });
    await startVideoDownload(1);

    const conditions = query.andWhere.mock.calls.map(([sql]) => sql).join(' ');
    expect(conditions).toContain(`'insightsStatus' = 'complete'`);
    expect(conditions).toContain(`'transcript' @>`);
    expect(claims.completeVideo).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        tokensUsed: 900,
        creditsCost: 5,
        dashboard: expect.objectContaining({
          meta: { correlationId: 'vid_test', insightsStatus: 'complete' },
        }),
      })
    );
    expect(CreditTransactionRepository.update).toHaveBeenCalledWith(9, {
      description: 'Video analysis (already processed)',
      referenceType: 'video_ai_processing',
      tokensUsed: null,
    });
    expect(providers.estimateDuration).not.toHaveBeenCalled();
    expect(providers.reserveDailyMinutes).not.toHaveBeenCalled();
  });

  it('does not reuse a video YouTube no longer shows', async () => {
    const query = finishedVideo({ dashboard: { meta: {} } });
    mocked(providers.youtubeOEmbed).mockResolvedValue({ status: 401 });
    await startVideoDownload(1);
    expect(query.getOne).not.toHaveBeenCalled();
  });

  it("tells the user when it is their own daily limit", async () => {
    mocked(providers.reserveDailyMinutes).mockResolvedValue('user');
    const state = ledger(1);
    await startVideoDownload(1);
    expect(state.update.set.mock.calls[0][0].errorMessage).toContain(
      'limit of 90 minutes'
    );
  });

  it('fills the missing windows from the captions', async () => {
    const windows = { segments: [], missing: [{ start: 0, end: 300 }] };
    const captions = {
      text: 'legenda',
      provider: 'supadata',
      segments: [{ time: '00:02', text: 'legenda' }],
    };
    mocked(providers.geminiTranscript).mockResolvedValue(windows);
    mocked(providers.supadataCaptions).mockResolvedValue(captions);
    await startVideoDownload(1);
    expect(providers.assembleTranscript).toHaveBeenCalledWith(
      windows,
      captions.segments,
      600
    );
    expect(logVideoEvent).toHaveBeenCalledWith(
      expect.objectContaining({ msg: 'transcript_holes_filled' })
    );
    expect(claims.saveTranscript).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ provider: 'gemini' })
    );
  });

  it.each([
    ['too many windows are missing', [{ start: 0, end: 300 }]],
    ['there is too little speech', []],
  ])('saves the captions alone when %s', async (_name, missing) => {
    mocked(providers.geminiTranscript).mockResolvedValue({
      segments: [],
      missing,
    });
    mocked(providers.assembleTranscript).mockReturnValue(null);
    mocked(providers.supadataCaptions).mockResolvedValue({
      text: 'legenda',
      provider: 'supadata',
      segments: [{ time: '00:02', text: 'legenda' }],
    });
    await startVideoDownload(1);
    expect(claims.saveTranscript).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ provider: 'supadata' })
    );
  });

  it('calls a video inaccessible only when YouTube agrees', async () => {
    mocked(providers.estimateDuration).mockResolvedValue({
      ok: false,
      reason: 'rejected',
    });

    mocked(providers.youtubeOEmbed).mockResolvedValue({ status: 404 });
    let state = ledger(1);
    await startVideoDownload(1);
    expect(failureCode(state)).toEqual(['VIDEO_INACCESSIBLE']);
    expect(providers.supadataCaptions).not.toHaveBeenCalled();

    mocked(providers.youtubeOEmbed).mockResolvedValue({ status: 200 });
    state = ledger(1);
    await startVideoDownload(1);
    expect(providers.supadataCaptions).toHaveBeenCalledTimes(1);
    expect(failureCode(state)).toEqual(['ALL_TRANSCRIPT_PROVIDERS_FAILED']);
  });

  it('refunds a video over the limit without generating anything', async () => {
    process.env.MAX_VIDEO_MINUTES = '9';
    const state = ledger(1);
    await startVideoDownload(1);
    expect(failureCode(state)).toEqual(['VIDEO_TOO_LONG']);
    expect(providers.reserveDailyMinutes).not.toHaveBeenCalled();
    expect(providers.geminiTranscript).not.toHaveBeenCalled();
  });

  it('applies the limit to captions of unknown duration', async () => {
    mocked(providers.estimateDuration).mockResolvedValue({
      ok: false,
      reason: 'unavailable',
    });
    mocked(providers.supadataCaptions).mockResolvedValue({
      text: 'a',
      provider: 'supadata',
      segments: [{ time: '90:01', text: 'a' }],
    });
    const state = ledger(1);
    await startVideoDownload(1);
    expect(failureCode(state)).toEqual(['VIDEO_TOO_LONG']);
    expect(claims.saveTranscript).not.toHaveBeenCalled();
  });

  it('tries free captions when the daily cap is reached', async () => {
    mocked(providers.reserveDailyMinutes).mockResolvedValue('global');
    const state = ledger(1);
    await startVideoDownload(1);
    expect(providers.geminiTranscript).not.toHaveBeenCalled();
    expect(providers.supadataCaptions).toHaveBeenCalledTimes(1);
    expect(failureCode(state)).toEqual(['DAILY_CAP_REACHED']);
  });

  it('spends nothing when the reservation cannot be stored', async () => {
    mocked(providers.reserveDailyMinutes).mockRejectedValue(new Error('db'));
    const state = ledger(1);
    await startVideoDownload(1);
    expect(providers.geminiTranscript).not.toHaveBeenCalled();
    expect(failureCode(state)).toEqual(['ALL_TRANSCRIPT_PROVIDERS_FAILED']);
  });

  it('fails with a refund when something unexpected breaks', async () => {
    mocked(providers.geminiTranscript).mockRejectedValue(new Error('secret'));
    const state = ledger(1);
    await startVideoDownload(1);
    expect(failureCode(state)).toEqual(['UNKNOWN']);
    expect(state.update.set.mock.calls[0][0].errorMessage).toBe(
      'Processing failed'
    );
    expect(state.insert).toHaveBeenCalledTimes(1);
  });
});

describe('failVideo', () => {
  const options = {
    stage: 'transcribe' as const,
    code: 'UNKNOWN' as const,
    message: 'x',
  };

  it('refunds once through the same transaction', async () => {
    const state = ledger(1);
    expect(await failVideo(ctx, options)).toBe(true);
    expect(state.insert).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amount: 5, type: 'refund', videoId: 1 })
    );
    expect(state.increment).toHaveBeenCalledWith(
      expect.anything(),
      { id: 7 },
      'credits',
      5
    );
  });

  it('writes no refund and no log for a finished video', async () => {
    const state = ledger(0);
    expect(await failVideo(ctx, options)).toBe(false);
    expect(state.insert).not.toHaveBeenCalled();
    expect(state.increment).not.toHaveBeenCalled();
    expect(logVideoEvent).not.toHaveBeenCalled();
  });

  it('lets a refund error out of the transaction, so the status rolls back', async () => {
    const state = ledger(1, { refundFails: true });
    await expect(failVideo(ctx, options)).rejects.toThrow('connection lost');
    expect(state.committed).toBe(false);
    expect(logVideoEvent).not.toHaveBeenCalled();
  });
});

describe('step B and the reaper', () => {
  const saved = {
    lastStage: 'ai',
    processingProvider: 'gemini',
    transcription: 'Olá',
    dashboard: { transcript: transcript.segments },
  };

  it('does nothing when another request owns the analysis', async () => {
    mocked(claims.claimForAnalysis).mockResolvedValue(false);
    await startAnalysis(1);
    expect(createCompletion).not.toHaveBeenCalled();
    expect(claims.completeVideo).not.toHaveBeenCalled();
  });

  it('never changes the ledger amount', async () => {
    mocked(VideoRepository.findOne).mockImplementation(async () => video(saved));
    mocked(CreditTransactionRepository.findOne).mockResolvedValue({
      id: 9,
      amount: -5,
    });
    createCompletion.mockRejectedValue(new Error('no key'));
    mocked(claims.claimStale).mockResolvedValue(true);

    expect(await reapVideo(1)).toBe(true);

    expect(claims.completeVideo).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        creditsCost: 5,
        dashboard: expect.objectContaining({
          transcript: transcript.segments,
          meta: expect.objectContaining({ insightsStatus: 'degraded' }),
        }),
      })
    );
    expect(createCompletion).not.toHaveBeenCalled();
    const [, values] = mocked(CreditTransactionRepository.update).mock.calls[0];
    expect(values).not.toHaveProperty('amount');
  });

  it('leaves the ledger alone when the video was finished by someone else', async () => {
    mocked(VideoRepository.findOne).mockImplementation(async () => video(saved));
    mocked(claims.claimStale).mockResolvedValue(true);
    mocked(claims.completeVideo).mockResolvedValue(false);
    await reapVideo(1);
    expect(CreditTransactionRepository.update).not.toHaveBeenCalled();
  });

  it('fails an abandoned video that has no transcript', async () => {
    mocked(claims.claimStale).mockResolvedValue(true);
    const state = ledger(1);
    await reapVideo(1);
    expect(failureCode(state)).toEqual(['PROCESSING_TIMEOUT']);
  });
});

describe('queued jobs', () => {
  it('fails only a video that is still waiting', async () => {
    mocked(VideoRepository.findOne).mockImplementation(async () =>
      video({ supadataJobId: 'job-1' })
    );
    mocked(providers.pollSupadataJob).mockResolvedValue('failed');
    const state = ledger(0);
    await pollJob(1);
    expect(state.update.andWhere).toHaveBeenCalledWith(
      expect.stringContaining(`NOT IN ('transcribed', 'ai', 'reaped')`)
    );
    expect(state.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['job', 1],
    ['ai', 0],
    ['reaped', 0],
  ])('the status route at lastStage %s polls %i times', async (lastStage, times) => {
    mocked(VideoRepository.findOne).mockImplementation(async () =>
      video({ supadataJobId: 'job-1', lastStage })
    );
    mocked(providers.pollSupadataJob).mockResolvedValue('pending');
    const send = jest.fn();
    await checkVideoStatusHandler(
      {
        params: { id: '1' },
        user: { userId: 7 },
        headers: {},
        log: { error: jest.fn() },
      } as never,
      { send, status: jest.fn(() => ({ send })) } as never
    );
    expect(providers.pollSupadataJob).toHaveBeenCalledTimes(times);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'transcribing',
        message: 'Video status: transcribing',
      })
    );
  });
});

describe('processAllChunksWithRetry', () => {
  const prompts = { system: '', user: (chunk: string) => chunk };
  const reply = (content: unknown) => ({
    usage: { total_tokens: 10 },
    choices: [{ message: { content: JSON.stringify(content) } }],
  });
  const chunks = ['a', 'b', 'c', 'd', 'e', 'f'];
  const asked = (body: { messages: Array<{ content: string }> }) =>
    body.messages[1].content;

  it('keeps the order with at most 4 requests at once', async () => {
    let active = 0;
    let peak = 0;
    createCompletion.mockImplementation(async (body) => {
      peak = Math.max(peak, ++active);
      const chunk = asked(body);
      await new Promise((r) => setTimeout(r, chunk === 'a' ? 20 : 2));
      active--;
      return reply({ chunk });
    });
    const { results, totalTokensUsed } = await processAllChunksWithRetry(
      chunks,
      'test',
      prompts
    );
    expect(results.map((r) => r.chunk)).toEqual(chunks);
    expect(totalTokensUsed).toBe(60);
    expect(peak).toBe(4);
  });

  it('does not duplicate chunks when a second attempt runs', async () => {
    let failures = 3;
    createCompletion.mockImplementation(async (body) => {
      const chunk = asked(body);
      if (chunk.startsWith('f') && failures-- > 0) throw new Error('busy');
      return reply({ chunk });
    });
    const { results } = await processAllChunksWithRetry(chunks, 'test', prompts);
    expect(results).toHaveLength(chunks.length);
  }, 20_000);

  it('throws once the deadline has passed', async () => {
    await expect(
      processAllChunksWithRetry(chunks, 'test', prompts, Date.now() - 1)
    ).rejects.toThrow('deadline');
    expect(createCompletion).not.toHaveBeenCalled();
  });
});
