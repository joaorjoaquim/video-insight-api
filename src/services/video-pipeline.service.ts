import { VideoRepository } from '../repositories/video.repository';
import { VideoEntity } from '../entities/Video';
import {
  maxVideoMinutes,
  userDailyAnalyses,
  userDailyMinutes,
} from '../config/pipeline-limits';
import { rewardReferrer } from './credit.service';
import {
  claimForAnalysis,
  claimForTranscription,
  claimStale,
  completeVideo,
  saveTranscript,
  storeJob,
} from '../lib/claim-video';
import { generateCorrelationId } from '../lib/generate-correlation-id';
import { untimedLines } from '../lib/untimed-lines';
import { buildPipelineContext, failVideo } from '../lib/fail-video';
import { logVideoEvent } from '../lib/log-video-event';
import { runWithVideoContext } from '../lib/request-context';
import { refreshSettings } from '../lib/settings';
import type {
  FailVideoOptions,
  VideoPipelineContext,
} from '../lib/video-types';
import {
  assembleTranscript,
  estimateDuration,
  extractYouTubeId,
  HOLE_TEXT,
  geminiTranscript,
  mapVdcStatusToTranscript,
  pollSupadataJob,
  releaseDailyMinutes,
  reserveAnalysis,
  reserveDailyMinutes,
  supadataCaptions,
  vdcCheckTranscriptionStatusOnce,
  vdcDownloadVideo,
  vdcEnabled,
  vdcRequestTranscription,
  youtubeOEmbed,
  type GeminiTranscript,
  type TranscriptResult,
} from './transcript-providers';
import { analyzeTranscript, toSeconds } from './analysis/analyze';
import { PROMPT_VERSION, type AnalysisLanguage } from './analysis/prompts';
import { SUMMARY_COLUMNS } from './video-read.service';

// Both steps run inside one 300 s function (vercel.json), so each leaves room for the calls that follow it.
const GEMINI_BUDGET_MS = 150_000;
const ANALYSIS_BUDGET_MS = 120_000;
const ANALYZE_IN_PLACE_MS = 160_000;

/** The language the analysis is written in: the person's, kept in the row since the submission. */
const languageOf = (video: VideoEntity): AnalysisLanguage =>
  video.dashboard?.meta?.language ?? 'pt-BR';

export async function getVideoById(id: number): Promise<VideoEntity | null> {
  return await VideoRepository.findOne({ where: { id } });
}

async function incrementAttempt(videoId: number): Promise<void> {
  await VideoRepository.increment({ id: videoId }, 'attemptCount', 1);
}

export async function updateVideo(
  id: number,
  updateData: Partial<VideoEntity>
): Promise<VideoEntity | null> {
  const maxRetries = 3;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await VideoRepository.update(id, updateData);
      return await getVideoById(id);
    } catch (error) {
      lastError = error;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  throw lastError;
}

async function runInContext<T>(
  videoId: number,
  fn: (ctx: VideoPipelineContext, video: VideoEntity) => Promise<T>
): Promise<T> {
  const video = await getVideoById(videoId);
  if (!video) {
    throw new Error('Video not found');
  }
  if (!video.correlationId) {
    const correlationId = generateCorrelationId();
    await VideoRepository.update(videoId, { correlationId });
    video.correlationId = correlationId;
  }
  const ctx = buildPipelineContext(video);
  return runWithVideoContext(ctx, () => fn(ctx, video));
}

/** Step A: from a submitted URL to a saved transcript, a queued provider job or a refunded failure. */
export async function startVideoDownload(videoId: number): Promise<void> {
  const startedAt = Date.now();
  if (!(await claimForTranscription(videoId))) return;
  await refreshSettings();

  await runInContext(videoId, async (ctx, video) => {
    try {
      await incrementAttempt(videoId);
      await logVideoEvent({
        ctx,
        stage: 'transcribe',
        event: 'started',
        msg: 'download_pipeline_started',
      });
      await transcribeVideo(ctx, languageOf(video));
    } catch (error) {
      await logVideoEvent({
        ctx,
        stage: 'transcribe',
        event: 'failed',
        msg: 'transcription_step_error',
        errorCode: 'UNKNOWN',
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
      });
      await failVideo(ctx, {
        stage: 'transcribe',
        code: 'UNKNOWN',
        message: 'Processing failed',
      });
    }
  });

  // Go on without waiting for a poll, so the video finishes even with the tab closed. Outside the block above: the
  // analysis settles its own failures.
  if (Date.now() - startedAt < ANALYZE_IN_PLACE_MS) await startAnalysis(videoId);
}

async function transcribeVideo(
  ctx: VideoPipelineContext,
  language: AnalysisLanguage
): Promise<void> {
  const geminiDeadline = Date.now() + GEMINI_BUDGET_MS;
  const youtubeId = extractYouTubeId(ctx.videoUrl);
  let windows: GeminiTranscript | null = null;
  let transcript: TranscriptResult | null = null;
  let duration: number | undefined;
  let cap: 'user' | 'global' | null = null;
  let hasNoSpeech = false;
  let isBusy = false;
  let isShown = false;
  // Gemini answered about the video itself (refused it, or its answer was not usable): then a captions service at
  // its limit is not why the video failed, and "later" would promise what nobody knows.
  let hasGeminiVerdict = false;

  if (youtubeId) {
    const page = await youtubeOEmbed(youtubeId);
    isShown = page.status === 200;
    await updateVideo(ctx.videoId, {
      videoId: youtubeId,
      ...(page.title && { title: page.title }),
      ...(page.thumbnail && { thumbnail: page.thumbnail }),
    });

    if (page.status === 200 && (await reuseVideo(ctx, youtubeId, language))) {
      return;
    }

    const estimate = await estimateDuration(youtubeId);
    if (estimate.ok === true) {
      duration = estimate.seconds;
      await updateVideo(ctx.videoId, { duration });
      if (duration > maxVideoMinutes() * 60) return failTooLong(ctx);

      const reserved = await tryReserve(ctx, duration);
      if (reserved === 'user' || reserved === 'global') cap = reserved;
      if (reserved === 'ok') {
        const attempt = await geminiTranscript(
          ctx,
          youtubeId,
          duration,
          geminiDeadline
        );
        windows = attempt.windows;
        hasNoSpeech = attempt.fault === 'no_speech';
        isBusy = attempt.fault === 'busy';
        hasGeminiVerdict = !isBusy;
        await releaseUnheard(ctx, attempt.unansweredSeconds);
      }
    } else if (
      // Google answers the same 400 for a missing video and for a bad key of ours; YouTube settles which one it is.
      estimate.reason === 'rejected' &&
      [400, 403, 404].includes(page.status)
    ) {
      await failVideo(ctx, {
        stage: 'transcribe',
        code: 'VIDEO_INACCESSIBLE',
        message: 'Video is private, removed or unavailable',
      });
      return;
    } else if (estimate.reason === 'busy') {
      isBusy = true;
    } else if (estimate.reason === 'rejected') {
      hasGeminiVerdict = true;
    }
  }

  if (windows && !windows.missing.length) {
    transcript = assembleTranscript(windows, null, duration);
  }
  if (!transcript) {
    const captions = await supadataCaptions(ctx);
    const captioned = captions && 'text' in captions ? captions : null;
    if (captions && 'busy' in captions && !hasGeminiVerdict) isBusy = true;

    if (windows?.missing.length) {
      transcript = assembleTranscript(windows, captioned?.segments, duration);
      if (transcript) {
        await logVideoEvent({
          ctx,
          stage: 'transcribe',
          event: 'completed',
          msg: 'transcript_holes_filled',
          provider: 'supadata',
          outputSummary: {
            missing: windows.missing,
            hasCaptions: !!captioned?.segments?.length,
          },
        });
      }
    }
    if (!transcript && captions && 'jobId' in captions) {
      await storeJob(ctx.videoId, {
        processingProvider: 'supadata',
        supadataJobId: captions.jobId,
      });
      return;
    }
    transcript ??= captioned;
  }

  if (transcript) return keepTranscript(ctx, transcript, language, duration);
  if (vdcEnabled() && (await startVdcJob(ctx))) return;

  await failVideo(
    ctx,
    // "Later" is only true for a video YouTube still shows.
    whyNoTranscript({ cap, hasNoSpeech, isBusy: isBusy && isShown })
  );
}

/**
 * What a person is told when no transcript could be made. The first that applies: our own daily limit; a video
 * Gemini heard whole and found nearly silent, whatever the captions service answered; a provider at its limit.
 * The messages reach the client and the refund's description, so they name no provider.
 */
function whyNoTranscript(seen: {
  cap: 'user' | 'global' | null;
  hasNoSpeech: boolean;
  isBusy: boolean;
}): FailVideoOptions {
  if (seen.cap) {
    return {
      stage: 'transcribe',
      code: 'DAILY_CAP_REACHED',
      message:
        seen.cap === 'user'
          ? `You reached today's limit of ${userDailyMinutes()} minutes of video, try again tomorrow`
          : 'Daily processing limit reached, try again tomorrow',
    };
  }
  if (seen.hasNoSpeech) {
    return {
      stage: 'transcribe',
      code: 'NO_SPEECH',
      message: 'The video has too little speech to transcribe',
    };
  }
  if (seen.isBusy) {
    return {
      stage: 'transcribe',
      code: 'PROVIDER_BUSY',
      message: 'The transcription service is at its limit, try again later',
    };
  }
  return {
    stage: 'transcribe',
    code: 'ALL_TRANSCRIPT_PROVIDERS_FAILED',
    message: 'No transcript could be generated',
  };
}

/**
 * A public video somebody already had processed costs nothing again: the whole result when it is in the same language,
 * or else its transcript, with only the analysis left to do.
 */
async function reuseVideo(
  ctx: VideoPipelineContext,
  youtubeId: string,
  language: AnalysisLanguage
): Promise<boolean> {
  const transcribed = () =>
    VideoRepository.createQueryBuilder('video')
      .where('video.videoId = :youtubeId AND video.id <> :id', {
        youtubeId,
        id: ctx.videoId,
      })
      .andWhere(`video.processingProvider = 'gemini'`)
      .andWhere(`video.transcription IS NOT NULL`)
      .andWhere(`video.dashboard->'transcript'->0 IS NOT NULL`)
      .andWhere(`NOT (video.dashboard->'transcript' @> :hole::jsonb)`, {
        hole: JSON.stringify([{ text: HOLE_TEXT }]),
      })
      .orderBy('video.id', 'DESC');

  const finished = await transcribed()
    .andWhere(`video.status = 'completed'`)
    .andWhere(`video.dashboard->'meta'->>'insightsStatus' = 'complete'`)
    .andWhere(`video.dashboard->'meta'->>'language' = :language`, { language })
    .andWhere(
      `(video.dashboard->'meta'->>'promptVersion')::int >= :version`,
      { version: PROMPT_VERSION }
    )
    .getOne();
  if (finished) {
    await finishVideo(
      ctx,
      {
        transcription: finished.transcription,
        duration: finished.duration,
        tokensUsed: finished.tokensUsed,
        processingProvider: finished.processingProvider,
        dashboard: {
          ...finished.dashboard,
          meta: {
            ...finished.dashboard.meta,
            correlationId: ctx.correlationId,
          },
        },
      },
      'video_reused'
    );
    return true;
  }

  const source = await transcribed().getOne();
  if (!source) return false;

  const saved = await saveTranscript(ctx.videoId, {
    text: source.transcription,
    segments: source.dashboard.transcript,
    provider: source.processingProvider,
    duration: source.duration ?? undefined,
    language,
  });
  if (saved) {
    await logVideoEvent({
      ctx,
      stage: 'transcribe',
      event: 'completed',
      msg: 'transcript_reused',
      provider: source.processingProvider,
      outputSummary: { fromVideoId: source.id },
    });
  }
  return true;
}

/** `null` means the reservation could not be stored, so nothing paid may run. */
async function tryReserve(
  ctx: VideoPipelineContext,
  seconds: number
): Promise<'ok' | 'user' | 'global' | null> {
  try {
    return await reserveDailyMinutes(ctx, seconds);
  } catch (error) {
    await logVideoEvent({
      ctx,
      stage: 'transcribe',
      event: 'failed',
      msg: 'gemini_reservation_failed',
      provider: 'gemini',
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
    });
    return null;
  }
}

/** The day's allowance counts what Google heard. A release that cannot be stored leaves the reservation whole. */
async function releaseUnheard(
  ctx: VideoPipelineContext,
  seconds: number
): Promise<void> {
  if (!(seconds > 0)) return;
  try {
    await releaseDailyMinutes(ctx, seconds);
  } catch (error) {
    await logVideoEvent({
      ctx,
      stage: 'transcribe',
      event: 'failed',
      msg: 'gemini_release_failed',
      provider: 'gemini',
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}

async function failTooLong(ctx: VideoPipelineContext): Promise<void> {
  await failVideo(ctx, {
    stage: 'transcribe',
    code: 'VIDEO_TOO_LONG',
    message: `Video is longer than the ${maxVideoMinutes()} minute limit`,
    onlyIfWaiting: true,
  });
}

async function keepTranscript(
  ctx: VideoPipelineContext,
  transcript: TranscriptResult,
  language: AnalysisLanguage,
  knownDuration?: number
): Promise<void> {
  const duration = transcript.duration ?? knownDuration;
  const segments = transcript.segments?.length
    ? transcript.segments
    : untimedLines(transcript.text);

  // Providers other than Gemini do not tell the duration beforehand; the last line does, when it has a time.
  const length = toSeconds(segments[segments.length - 1]?.time ?? '') ?? duration;
  if (length && length > maxVideoMinutes() * 60) {
    return failTooLong(ctx);
  }

  const saved = await saveTranscript(ctx.videoId, {
    text: transcript.text,
    segments,
    provider: transcript.provider,
    duration,
    language,
  });
  if (!saved) return;

  await logVideoEvent({
    ctx,
    stage: 'transcribe',
    event: 'completed',
    msg: 'transcript_saved',
    provider: transcript.provider,
    outputSummary: {
      segments: segments.length,
      textLength: transcript.text.length,
    },
  });
}

async function startVdcJob(ctx: VideoPipelineContext): Promise<boolean> {
  const download = await vdcDownloadVideo(ctx, ctx.videoUrl).catch(() => null);
  if (!download?.success || !download.data) return false;

  const { videoId, title, duration, thumbnail, downloadUrl } = download.data;
  await updateVideo(ctx.videoId, { title, duration, thumbnail, downloadUrl });

  const job = await vdcRequestTranscription(ctx, videoId, null).catch(() => null);
  if (!job?.success || !job.data) return false;

  return storeJob(ctx.videoId, {
    processingProvider: 'videodowncut',
    transcriptionId: job.data.transcriptionId,
  });
}

/** One check of a transcript queued at Supadata or VideoDownCut. */
export async function pollJob(videoId: number): Promise<void> {
  await refreshSettings();
  await runInContext(videoId, async (ctx, video) => {
    const result = video.supadataJobId
      ? await pollSupadataJob(ctx, video.supadataJobId)
      : await pollVdcJob(ctx, video.transcriptionId);

    if (result === 'pending') return;
    if (result === 'failed') {
      await failVideo(ctx, {
        stage: 'transcribe',
        code: 'ALL_TRANSCRIPT_PROVIDERS_FAILED',
        message: 'No transcript could be generated',
        onlyIfWaiting: true,
      });
      return;
    }
    await keepTranscript(
      ctx,
      result,
      languageOf(video),
      video.duration ?? undefined
    );
  });
}

async function pollVdcJob(
  ctx: VideoPipelineContext,
  transcriptionId: string
): Promise<TranscriptResult | 'pending' | 'failed'> {
  const status = await vdcCheckTranscriptionStatusOnce(ctx, transcriptionId);
  const transcript = mapVdcStatusToTranscript(status);
  if (transcript) return transcript;
  return status.data?.status === 'failed' ? 'failed' : 'pending';
}

/** Step B: from a saved transcript to the finished video. Returns false when another request owns the analysis. */
export async function startAnalysis(videoId: number): Promise<boolean> {
  if (!(await claimForAnalysis(videoId))) return false;
  await refreshSettings();

  await runInContext(videoId, async (ctx, video) => {
    await completeWithTranscript(ctx, video);
  });
  return true;
}

/**
 * Settles a video abandoned by a killed function. Returns whether it failed it: false when the video is not stale,
 * and when it finished between the claim and the failure. The claim comes first because runInContext may write the
 * row, which would make it look fresh.
 */
export async function reapVideo(videoId: number): Promise<boolean> {
  if (!(await claimStale(videoId))) return false;

  return runInContext(videoId, (ctx, video) =>
    video.transcription
      ? failAnalysis(ctx)
      : failVideo(ctx, {
          stage: 'poll',
          code: 'PROCESSING_TIMEOUT',
          message: 'Processing timed out',
        })
  );
}

async function completeWithTranscript(
  ctx: VideoPipelineContext,
  video: VideoEntity
): Promise<void> {
  const language = languageOf(video);
  const segments = video.dashboard?.transcript ?? [];
  let analysis: Awaited<ReturnType<typeof analyzeTranscript>>;

  try {
    const reserved = await reserveAnalysis(ctx);
    if (reserved !== 'ok') {
      await failVideo(ctx, {
        stage: 'ai',
        code: 'DAILY_CAP_REACHED',
        message:
          reserved === 'user'
            ? `You reached today's limit of ${userDailyAnalyses()} summaries, try again tomorrow`
            : 'Daily processing limit reached, try again tomorrow',
      });
      return;
    }
    analysis = await analyzeTranscript({
      segments,
      title: video.title,
      language,
      duration: video.duration,
      ctx,
      deadline: Date.now() + ANALYSIS_BUDGET_MS,
    });
  } catch (error) {
    await logVideoEvent({
      ctx,
      stage: 'ai',
      event: 'failed',
      msg: 'analysis_failed',
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
      errorCode: 'ANALYSIS_FAILED',
    });
    await failAnalysis(ctx);
    return;
  }

  const { dashboard, tokensUsed, model, complete } = analysis;
  const insightsStatus = complete ? 'complete' : 'partial';
  await finishVideo(
    ctx,
    {
      dashboard: {
        ...dashboard,
        transcript: segments,
        meta: {
          correlationId: ctx.correlationId,
          insightsStatus,
          promptVersion: PROMPT_VERSION,
          language,
          model,
          transcriptProvider: video.processingProvider,
        },
      },
      tokensUsed,
    },
    'video_processing_completed',
    {
      tokensUsed,
      insightsStatus,
      transcriptLength: video.transcription.length,
    }
  );
}

/** Nobody pays for a video without its summary. The transcript stays, so sending the link again only redoes this. */
function failAnalysis(ctx: VideoPipelineContext): Promise<boolean> {
  return failVideo(ctx, {
    stage: 'ai',
    code: 'ANALYSIS_FAILED',
    message: 'The transcript is ready, but the summary could not be made',
  });
}

/** The debit of the submission is the price, and it is never edited: finishing a video writes nothing to the ledger. */
async function finishVideo(
  ctx: VideoPipelineContext,
  values: Partial<VideoEntity>,
  msg: string,
  outputSummary?: Record<string, unknown>
): Promise<void> {
  const completed = await completeVideo(ctx.videoId, {
    ...values,
    failureStage: null,
    failureCode: null,
    errorMessage: null,
  });
  if (!completed) return;

  await logVideoEvent({
    ctx,
    stage: 'ai',
    event: 'completed',
    msg,
    outputSummary,
  });

  await rewardReferrer(ctx.userId);
}

export async function getVideosByUserId(
  userId: number,
  status?: string,
  limit?: number,
  offset?: number
): Promise<VideoEntity[]> {
  const queryBuilder = VideoRepository.createQueryBuilder('video')
    .select(SUMMARY_COLUMNS.map((column) => `video.${column}`))
    .where('video.userId = :userId', { userId })
    .orderBy('video.createdAt', 'DESC');
  if (status) queryBuilder.andWhere('video.status = :status', { status });
  if (limit) queryBuilder.limit(limit);
  if (offset) queryBuilder.offset(offset);
  return await queryBuilder.getMany();
}

export async function getVideosCountByUserId(
  userId: number,
  status?: string
): Promise<number> {
  const queryBuilder = VideoRepository.createQueryBuilder('video').where(
    'video.userId = :userId',
    { userId }
  );
  if (status) queryBuilder.andWhere('video.status = :status', { status });
  return await queryBuilder.getCount();
}

export async function getFailedVideos(
  userId?: number,
  limit: number = 50,
  offset: number = 0
): Promise<{
  videos: VideoEntity[];
  total: number;
  errorSummary: {
    downloadFailures: number;
    transcriptionFailures: number;
    aiProcessingFailures: number;
    creditFailures: number;
    unknownFailures: number;
  };
}> {
  const queryBuilder = VideoRepository.createQueryBuilder('video')
    .where('video.status = :status', { status: 'failed' })
    .orderBy('video.updatedAt', 'DESC');

  if (userId) {
    queryBuilder.andWhere('video.userId = :userId', { userId });
  }

  const videos = await queryBuilder.limit(limit).offset(offset).getMany();
  const total = await queryBuilder.getCount();

  const errorSummary = {
    downloadFailures: 0,
    transcriptionFailures: 0,
    aiProcessingFailures: 0,
    creditFailures: 0,
    unknownFailures: 0,
  };

  videos.forEach((video) => {
    const stage = video.failureStage || '';
    if (stage === 'download') errorSummary.downloadFailures++;
    else if (stage === 'transcribe' || stage === 'poll')
      errorSummary.transcriptionFailures++;
    else if (stage === 'ai') errorSummary.aiProcessingFailures++;
    else if (stage === 'credits') errorSummary.creditFailures++;
    else {
      const msg = video.errorMessage?.toLowerCase() || '';
      if (msg.includes('download') || msg.includes('videodowncut'))
        errorSummary.downloadFailures++;
      else if (msg.includes('transcription') || msg.includes('transcribe'))
        errorSummary.transcriptionFailures++;
      else if (msg.includes('ai') || msg.includes('openai'))
        errorSummary.aiProcessingFailures++;
      else if (msg.includes('credit')) errorSummary.creditFailures++;
      else errorSummary.unknownFailures++;
    }
  });

  return { videos, total, errorSummary };
}
