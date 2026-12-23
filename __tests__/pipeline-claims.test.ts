import './helpers/safe-env';

jest.mock('../src/services/analysis/analyze', () => ({
  ...jest.requireActual('../src/services/analysis/analyze'),
  analyzeTranscript: jest.fn(),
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
jest.mock('../src/services/credit.service', () => ({
  rewardReferrer: jest.fn(),
}));
jest.mock('../src/lib/ledger', () => ({
  refundVideoCredits: jest.fn(async () => 100),
}));
jest.mock('../src/lib/settings', () => ({
  refreshSettings: jest.fn(async () => {}),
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
  releaseDailyMinutes: jest.fn(),
  reserveAnalysis: jest.fn(),
  reserveDailyMinutes: jest.fn(),
  supadataCaptions: jest.fn(),
  vdcCheckTranscriptionStatusOnce: jest.fn(),
  vdcDownloadVideo: jest.fn(),
  vdcEnabled: jest.fn(() => false),
  vdcRequestTranscription: jest.fn(),
  youtubeOEmbed: jest.fn(),
}));

import { PROMPT_VERSION } from '../src/services/analysis/prompts';
import { connectionSource } from '../src/config/db.config';
import { VideoRepository } from '../src/repositories/video.repository';
import { logVideoEvent } from '../src/lib/log-video-event';
import { failVideo } from '../src/lib/fail-video';
import { refundVideoCredits } from '../src/lib/ledger';
import { rewardReferrer } from '../src/services/credit.service';
import * as claims from '../src/lib/claim-video';
import { refreshSettings } from '../src/lib/settings';
import * as providers from '../src/services/transcript-providers';
import {
  pollJob,
  reapVideo,
  startAnalysis,
  startVideoDownload,
} from '../src/services/video-pipeline.service';
import { analyzeTranscript } from '../src/services/analysis/analyze';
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
function ledger(affected: number, { refundFails = false, debit = -5 } = {}) {
  const update: Record<string, jest.Mock> = {};
  for (const step of ['update', 'set', 'where', 'andWhere']) {
    update[step] = jest.fn(() => update);
  }
  update.execute = jest.fn(async () => ({ affected }));
  mocked(refundVideoCredits).mockImplementation(async () => {
    if (refundFails) throw new Error('connection lost');
    return 100;
  });
  const state = { update, committed: false };
  mocked(connectionSource.transaction).mockImplementation(
    async (run: (manager: unknown) => Promise<unknown>) => {
      const result = await run({
        createQueryBuilder: () => update,
        findOne: async () => ({ id: 9, amount: debit }),
      });
      state.committed = true;
      return result;
    }
  );
  return state;
}

const failureCode = (state: ReturnType<typeof ledger>) =>
  state.update.set.mock.calls.map(([values]) => values.failureCode);

/** The lookups of a video somebody already had processed: the finished one, then any with a transcript. */
function processedVideo(finished: unknown, transcribed: unknown = null) {
  const query: Record<string, jest.Mock> = {};
  for (const step of ['where', 'andWhere', 'orderBy']) {
    query[step] = jest.fn(() => query);
  }
  query.getOne = jest
    .fn()
    .mockResolvedValueOnce(finished)
    .mockResolvedValueOnce(transcribed);
  mocked(VideoRepository.createQueryBuilder).mockReturnValue(query);
  return query;
}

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
  processedVideo(null);
  mocked(claims.completeVideo).mockResolvedValue(true);
  mocked(claims.saveTranscript).mockResolvedValue(true);
  mocked(claims.claimStale).mockResolvedValue(false);
  mocked(providers.youtubeOEmbed).mockResolvedValue({ status: 200, title: 'Aula' });
  mocked(providers.estimateDuration).mockResolvedValue({ ok: true, seconds: 600 });
  mocked(providers.reserveDailyMinutes).mockResolvedValue('ok');
  mocked(providers.reserveAnalysis).mockResolvedValue('ok');
  mocked(analyzeTranscript).mockResolvedValue({
    dashboard: { summary: { text: 'Resumo' } },
    tokensUsed: 900,
    model: 'gemini-3.5-flash-lite',
    complete: true,
  });
  mocked(providers.geminiTranscript).mockResolvedValue({
    windows: { segments: [], missing: [] },
    fault: null,
    unansweredSeconds: 0,
  });
  mocked(providers.releaseDailyMinutes).mockResolvedValue(undefined);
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
    const query = processedVideo({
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
    mocked(VideoRepository.findOne).mockImplementation(async () =>
      video({ dashboard: { meta: { language: 'en' } } })
    );
    await startVideoDownload(1);

    const conditions = query.andWhere.mock.calls.map(([sql]) => sql).join(' ');
    expect(conditions).toContain(`'insightsStatus' = 'complete'`);
    expect(conditions).toContain(`'transcript' @>`);
    expect(conditions).toContain(`processingProvider = 'gemini'`);
    expect(query.andWhere).toHaveBeenCalledWith(
      expect.stringContaining(`'language' = :language`),
      { language: 'en' }
    );
    expect(query.andWhere).toHaveBeenCalledWith(
      expect.stringContaining(`'promptVersion')::int >=`),
      { version: PROMPT_VERSION }
    );
    expect(claims.completeVideo).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        tokensUsed: 900,
        dashboard: expect.objectContaining({
          meta: { correlationId: 'vid_test', insightsStatus: 'complete' },
        }),
      })
    );
    expect(providers.estimateDuration).not.toHaveBeenCalled();
    expect(providers.reserveDailyMinutes).not.toHaveBeenCalled();
  });

  it('reuses only the transcript when the analysis is old or in another language', async () => {
    processedVideo(null, {
      id: 5,
      transcription: 'Olá',
      duration: 600,
      processingProvider: 'gemini',
      dashboard: { transcript: transcript.segments },
    });
    await startVideoDownload(1);
    expect(claims.saveTranscript).toHaveBeenCalledWith(1, {
      ...transcript,
      language: 'pt-BR',
    });
    expect(claims.claimForAnalysis).toHaveBeenCalledWith(1);
    expect(claims.completeVideo).not.toHaveBeenCalled();
    expect(providers.estimateDuration).not.toHaveBeenCalled();
    expect(providers.reserveDailyMinutes).not.toHaveBeenCalled();
    expect(providers.geminiTranscript).not.toHaveBeenCalled();
  });

  it('does not reuse a video YouTube no longer shows', async () => {
    const query = processedVideo({ dashboard: { meta: {} } });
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
    mocked(providers.geminiTranscript).mockResolvedValue({ windows, fault: null });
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
      windows: { segments: [], missing },
      fault: null,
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

  const heardNothing = { windows: null, fault: 'no_speech' };
  const busyCaptions = { busy: true };
  it.each<[string, string, string, () => void]>([
    [
      'PROVIDER_BUSY',
      'The transcription service is at its limit, try again later',
      'Gemini was at its limit',
      () => mocked(providers.geminiTranscript).mockResolvedValue({ windows: null, fault: 'busy' }),
    ],
    [
      'PROVIDER_BUSY',
      'The transcription service is at its limit, try again later',
      'the duration could not be asked for',
      () => mocked(providers.estimateDuration).mockResolvedValue({ ok: false, reason: 'busy' }),
    ],
    [
      'PROVIDER_BUSY',
      'The transcription service is at its limit, try again later',
      'only the captions service was at its limit',
      () => {
        mocked(providers.estimateDuration).mockResolvedValue({ ok: false, reason: 'unavailable' });
        mocked(providers.supadataCaptions).mockResolvedValue(busyCaptions);
      },
    ],
    [
      'NO_SPEECH',
      'The video has too little speech to transcribe',
      'Gemini heard nothing',
      () => mocked(providers.geminiTranscript).mockResolvedValue(heardNothing),
    ],
    [
      'NO_SPEECH',
      'The video has too little speech to transcribe',
      'Gemini heard nothing and the captions service was at its limit',
      () => {
        mocked(providers.geminiTranscript).mockResolvedValue(heardNothing);
        mocked(providers.supadataCaptions).mockResolvedValue(busyCaptions);
      },
    ],
    [
      'NO_SPEECH',
      'The video has too little speech to transcribe',
      'Gemini heard two lines',
      () => {
        mocked(providers.geminiTranscript).mockResolvedValue({
          windows: { segments: [{ seconds: 0, text: 'Oi' }, { seconds: 100, text: 'Tchau' }], missing: [] },
          fault: 'no_speech',
        });
        mocked(providers.assembleTranscript).mockReturnValue(null);
      },
    ],
    [
      'ALL_TRANSCRIPT_PROVIDERS_FAILED',
      'No transcript could be generated',
      'nobody says why',
      () => mocked(providers.geminiTranscript).mockResolvedValue({ windows: null, fault: null }),
    ],
    [
      'ALL_TRANSCRIPT_PROVIDERS_FAILED',
      'No transcript could be generated',
      'providers were at their limit but YouTube does not show the video',
      () => {
        mocked(providers.youtubeOEmbed).mockResolvedValue({ status: 404 });
        mocked(providers.estimateDuration).mockResolvedValue({ ok: false, reason: 'busy' });
        mocked(providers.supadataCaptions).mockResolvedValue(busyCaptions);
      },
    ],
    [
      'ALL_TRANSCRIPT_PROVIDERS_FAILED',
      'No transcript could be generated',
      'Google refuses a video YouTube shows, and only the captions service was at its limit',
      () => {
        mocked(providers.estimateDuration).mockResolvedValue({ ok: false, reason: 'rejected' });
        mocked(providers.supadataCaptions).mockResolvedValue(busyCaptions);
      },
    ],
    [
      'ALL_TRANSCRIPT_PROVIDERS_FAILED',
      'No transcript could be generated',
      "Gemini's answer could not be used, and only the captions service was at its limit",
      () => {
        mocked(providers.geminiTranscript).mockResolvedValue({ windows: null, fault: null });
        mocked(providers.supadataCaptions).mockResolvedValue(busyCaptions);
      },
    ],
    [
      'PROVIDER_BUSY',
      'The transcription service is at its limit, try again later',
      'Gemini and the captions service were both at their limit',
      () => {
        mocked(providers.geminiTranscript).mockResolvedValue({ windows: null, fault: 'busy' });
        mocked(providers.supadataCaptions).mockResolvedValue(busyCaptions);
      },
    ],
    [
      'DAILY_CAP_REACHED',
      'Daily processing limit reached, try again tomorrow',
      'our own limit kept Gemini out, whatever the captions service said',
      () => {
        mocked(providers.reserveDailyMinutes).mockResolvedValue('global');
        mocked(providers.supadataCaptions).mockResolvedValue(busyCaptions);
      },
    ],
  ])('fails as %s (%s) when %s', async (code, message, _name, arrange) => {
    arrange();
    const state = ledger(1);
    await startVideoDownload(1);
    expect(failureCode(state)).toEqual([code]);
    expect(state.update.set.mock.calls[0][0].errorMessage).toBe(message);
    expect(refundVideoCredits).toHaveBeenCalledTimes(1);
    expect(claims.saveTranscript).not.toHaveBeenCalled();
  });

  it('asks nothing of Gemini and reserves nothing when the duration could not be asked for', async () => {
    mocked(providers.estimateDuration).mockResolvedValue({ ok: false, reason: 'busy' });
    ledger(1);
    await startVideoDownload(1);
    expect(providers.reserveDailyMinutes).not.toHaveBeenCalled();
    expect(providers.geminiTranscript).not.toHaveBeenCalled();
    expect(providers.supadataCaptions).toHaveBeenCalledTimes(1);
  });

  it('lets the captions rescue a video Gemini heard nothing in', async () => {
    mocked(providers.geminiTranscript).mockResolvedValue(heardNothing);
    mocked(providers.supadataCaptions).mockResolvedValue({
      text: 'legenda',
      provider: 'supadata',
      segments: [{ time: '00:02', text: 'legenda' }],
    });
    const state = ledger(1);
    await startVideoDownload(1);
    expect(claims.saveTranscript).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ provider: 'supadata' })
    );
    expect(failureCode(state)).toEqual([]);
  });

  it('gives back the seconds Gemini never heard, once', async () => {
    mocked(providers.geminiTranscript).mockResolvedValue({
      windows: null,
      fault: 'busy',
      unansweredSeconds: 480,
    });
    ledger(1);
    await startVideoDownload(1);
    expect(providers.releaseDailyMinutes).toHaveBeenCalledTimes(1);
    expect(providers.releaseDailyMinutes).toHaveBeenCalledWith(
      expect.objectContaining({ videoId: 1, userId: 7 }),
      480
    );
  });

  it('gives nothing back when every window was heard', async () => {
    await startVideoDownload(1);
    expect(claims.saveTranscript).toHaveBeenCalledTimes(1);
    expect(providers.releaseDailyMinutes).not.toHaveBeenCalled();
  });

  it('goes on when the release cannot be stored', async () => {
    mocked(providers.geminiTranscript).mockResolvedValue({
      windows: { segments: [], missing: [] },
      fault: null,
      unansweredSeconds: 300,
    });
    mocked(providers.releaseDailyMinutes).mockRejectedValue(new Error('db'));
    const state = ledger(1);
    await startVideoDownload(1);
    expect(claims.saveTranscript).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ provider: 'gemini' })
    );
    expect(failureCode(state)).toEqual([]);
    expect(logVideoEvent).toHaveBeenCalledWith(
      expect.objectContaining({ msg: 'gemini_release_failed' })
    );
  });

  it('reads the settings after its claim and before any limit', async () => {
    await startVideoDownload(1);
    expect(refreshSettings).toHaveBeenCalled();
    const read = mocked(refreshSettings).mock.invocationCallOrder[0];
    expect(mocked(claims.claimForTranscription).mock.invocationCallOrder[0]).toBeLessThan(read);
    expect(read).toBeLessThan(mocked(providers.reserveDailyMinutes).mock.invocationCallOrder[0]);
  });

  it('reads no settings for a video another request owns', async () => {
    mocked(claims.claimForTranscription).mockResolvedValue(false);
    await startVideoDownload(1);
    expect(refreshSettings).not.toHaveBeenCalled();
  });

  it('fails with a refund when something unexpected breaks', async () => {
    mocked(providers.geminiTranscript).mockRejectedValue(new Error('secret'));
    const state = ledger(1);
    await startVideoDownload(1);
    expect(failureCode(state)).toEqual(['UNKNOWN']);
    expect(state.update.set.mock.calls[0][0].errorMessage).toBe(
      'Processing failed'
    );
    expect(refundVideoCredits).toHaveBeenCalledTimes(1);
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
    expect(state.committed).toBe(true);
    expect(refundVideoCredits).toHaveBeenCalledTimes(1);
    expect(refundVideoCredits).toHaveBeenCalledWith(expect.anything(), {
      userId: 7,
      videoId: 1,
      amount: 5,
      description: 'Refund: x',
      referenceType: 'transcribe_refund',
    });
  });

  it('fails a video that was charged nothing, with nothing to give back', async () => {
    const state = ledger(1, { debit: 0 });
    expect(await failVideo(ctx, options)).toBe(true);
    expect(state.committed).toBe(true);
    expect(refundVideoCredits).not.toHaveBeenCalled();
  });

  it('writes no refund and no log for a finished video', async () => {
    const state = ledger(0);
    expect(await failVideo(ctx, options)).toBe(false);
    expect(state.committed).toBe(true);
    expect(refundVideoCredits).not.toHaveBeenCalled();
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

  const analyzing = () => {
    mocked(claims.claimForAnalysis).mockResolvedValue(true);
    mocked(VideoRepository.findOne).mockImplementation(async () =>
      video({
        ...saved,
        dashboard: { ...saved.dashboard, meta: { language: 'en' } },
        title: 'Aula',
        duration: 600,
      })
    );
  };

  it('does nothing when another request owns the analysis, and says so', async () => {
    expect(await startAnalysis(1)).toBe(false);
    expect(providers.reserveAnalysis).not.toHaveBeenCalled();
    expect(analyzeTranscript).not.toHaveBeenCalled();
    expect(claims.completeVideo).not.toHaveBeenCalled();
  });

  it('reads the settings after its claim and before any limit', async () => {
    analyzing();
    await startAnalysis(1);
    const read = mocked(refreshSettings).mock.invocationCallOrder[0];
    expect(mocked(claims.claimForAnalysis).mock.invocationCallOrder[0]).toBeLessThan(read);
    expect(read).toBeLessThan(mocked(providers.reserveAnalysis).mock.invocationCallOrder[0]);
  });

  it('completes with the analysis, its version and language', async () => {
    analyzing();
    expect(await startAnalysis(1)).toBe(true);

    expect(analyzeTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        segments: transcript.segments,
        title: 'Aula',
        language: 'en',
        duration: 600,
      })
    );
    expect(claims.completeVideo).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        tokensUsed: 900,
        dashboard: {
          summary: { text: 'Resumo' },
          transcript: transcript.segments,
          meta: {
            correlationId: 'vid_test',
            insightsStatus: 'complete',
            promptVersion: PROMPT_VERSION,
            language: 'en',
            model: 'gemini-3.5-flash-lite',
            transcriptProvider: 'gemini',
          },
        },
      })
    );
  });

  // That it writes nothing to the ledger is held by the single-writer case of ledger.test.ts.
  it.each([
    [true, 1],
    [false, 0],
  ])('completed by this request: %s, so the invitation is settled %i times', async (completed, calls) => {
    analyzing();
    mocked(claims.completeVideo).mockResolvedValue(completed);
    await startAnalysis(1);
    expect(mocked(claims.completeVideo).mock.calls[0][1]).not.toHaveProperty('creditsCost');
    expect(rewardReferrer).toHaveBeenCalledTimes(calls);
  });

  it('marks an analysis with a part missing, so nobody else gets it', async () => {
    analyzing();
    mocked(analyzeTranscript).mockResolvedValue({
      dashboard: {},
      tokensUsed: 1,
      model: 'm',
      complete: false,
    });
    await startAnalysis(1);
    const [, values] = mocked(claims.completeVideo).mock.calls[0];
    expect(values.dashboard.meta.insightsStatus).toBe('partial');
  });

  it.each([
    ['the analysis fails', () => mocked(analyzeTranscript).mockRejectedValue(new Error('down')), 'ANALYSIS_FAILED', 1],
    ['the reservation cannot be stored', () => mocked(providers.reserveAnalysis).mockRejectedValue(new Error('db')), 'ANALYSIS_FAILED', 0],
    ["the day's analyses are used up", () => mocked(providers.reserveAnalysis).mockResolvedValue('user'), 'DAILY_CAP_REACHED', 0],
  ])('gives the credits back once when %s', async (_, arrange, code, asked) => {
    analyzing();
    arrange();
    const state = ledger(1);
    await startAnalysis(1);
    expect(failureCode(state)).toEqual([code]);
    expect(refundVideoCredits).toHaveBeenCalledTimes(1);
    expect(analyzeTranscript).toHaveBeenCalledTimes(asked);
    expect(claims.completeVideo).not.toHaveBeenCalled();
    // The states this happens in are the ones `onlyIfWaiting` leaves out.
    expect(state.update.andWhere).toHaveBeenCalledTimes(1);
  });

  it('gives the credits back for an analysis that was abandoned', async () => {
    mocked(VideoRepository.findOne).mockImplementation(async () => video(saved));
    mocked(claims.claimStale).mockResolvedValue(true);
    const state = ledger(1);
    expect(await reapVideo(1)).toBe(true);
    expect(failureCode(state)).toEqual(['ANALYSIS_FAILED']);
    expect(analyzeTranscript).not.toHaveBeenCalled();
  });

  it('fails an abandoned video that has no transcript', async () => {
    mocked(claims.claimStale).mockResolvedValue(true);
    const state = ledger(1);
    expect(await reapVideo(1)).toBe(true);
    expect(failureCode(state)).toEqual(['PROCESSING_TIMEOUT']);
  });

  it('says a video was not reaped when it finished in between', async () => {
    mocked(claims.claimStale).mockResolvedValue(true);
    ledger(0);
    expect(await reapVideo(1)).toBe(false);
    mocked(VideoRepository.findOne).mockImplementation(async () => video(saved));
    expect(await reapVideo(1)).toBe(false);
    expect(refundVideoCredits).not.toHaveBeenCalled();
  });

  it('says a video is not stale without touching it', async () => {
    expect(await reapVideo(1)).toBe(false);
    expect(connectionSource.transaction).not.toHaveBeenCalled();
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
    expect(refundVideoCredits).not.toHaveBeenCalled();
  });

  it('reads the settings before it checks a queued job', async () => {
    mocked(VideoRepository.findOne).mockImplementation(async () =>
      video({ supadataJobId: 'job-1', lastStage: 'job' })
    );
    mocked(providers.pollSupadataJob).mockResolvedValue('pending');
    await pollJob(1);
    expect(mocked(refreshSettings).mock.invocationCallOrder[0]).toBeLessThan(
      mocked(providers.pollSupadataJob).mock.invocationCallOrder[0]
    );
  });

  it('a job that failed at the provider stays the general failure', async () => {
    mocked(VideoRepository.findOne).mockImplementation(async () =>
      video({ supadataJobId: 'job-1', lastStage: 'job' })
    );
    mocked(providers.pollSupadataJob).mockResolvedValue('failed');
    const state = ledger(1);
    await pollJob(1);
    expect(failureCode(state)).toEqual(['ALL_TRANSCRIPT_PROVIDERS_FAILED']);
    expect(refundVideoCredits).toHaveBeenCalledTimes(1);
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
