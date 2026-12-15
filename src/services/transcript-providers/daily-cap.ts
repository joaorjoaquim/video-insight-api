import type { EntityManager } from 'typeorm';
import { connectionSource } from '../../config/db.config';
import {
  dailyAnalyses,
  dailyCapMinutes,
  userDailyAnalyses,
  userDailyMinutes,
} from '../../config/pipeline-limits';
import { VideoProcessingLogEntity } from '../../entities/VideoProcessingLog';
import type { VideoPipelineContext } from '../../lib/video-types';

const RESERVED = 'gemini_minutes_reserved';
const ANALYSIS = 'analysis_started';
const LOCK_KEY = 160_601;

export const lockDailyUsage = (manager: EntityManager) =>
  manager.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);

const TODAY = `"createdAt" >= date_trunc('day', now())`;

/** An account leaves with its events, but what it used of today stays used for everybody. */
export const keepUsageOf = (manager: EntityManager, userId: number) =>
  manager.query(
    `INSERT INTO deleted_usage (seconds, analyses)
     SELECT seconds, analyses FROM (
       SELECT COALESCE(SUM(("outputSummary"->>'seconds')::int) FILTER (WHERE msg = $2), 0)::int AS seconds,
              (COUNT(*) FILTER (WHERE msg = $3))::int AS analyses
         FROM video_processing_logs WHERE "userId" = $1 AND ${TODAY}
     ) used WHERE seconds > 0 OR analyses > 0`,
    [userId, RESERVED, ANALYSIS]
  );

/**
 * Reserves video seconds of today's paid budget, or tells which limit they do not fit: the user's or everyone's. It
 * writes the row itself because logVideoEvent hides insert errors: a reservation that is not stored must throw, never
 * let the call through. The reservation stays when the transcription fails, since its tokens may have been billed.
 */
export async function reserveDailyMinutes(
  ctx: VideoPipelineContext,
  seconds: number
): Promise<'ok' | 'user' | 'global'> {
  return connectionSource.transaction(async (manager) => {
    await lockDailyUsage(manager);
    const [{ used, mine }] = await manager.query(
      `SELECT COALESCE(SUM(("outputSummary"->>'seconds')::int), 0)::int
                + (SELECT COALESCE(SUM(seconds), 0)::int FROM deleted_usage WHERE ${TODAY}) AS used,
              COALESCE(SUM(("outputSummary"->>'seconds')::int) FILTER (WHERE "userId" = $2), 0)::int AS mine
         FROM video_processing_logs
        WHERE msg = $1 AND ${TODAY}`,
      [RESERVED, ctx.userId]
    );
    if (mine + seconds > userDailyMinutes() * 60) return 'user';
    if (used + seconds > dailyCapMinutes() * 60) return 'global';

    await manager.insert(VideoProcessingLogEntity, {
      correlationId: ctx.correlationId,
      videoId: ctx.videoId,
      userId: ctx.userId,
      videoUrl: ctx.videoUrl,
      stage: 'transcribe',
      event: 'started',
      msg: RESERVED,
      provider: 'gemini',
      attempt: 1,
      outputSummary: { seconds },
    });
    return 'ok';
  });
}

/**
 * Counts this analysis among today's, or tells whose limit is used up. Like the minutes, it writes its own row:
 * if that fails it throws, and nothing paid may run.
 */
export async function reserveAnalysis(
  ctx: VideoPipelineContext
): Promise<'ok' | 'user' | 'global'> {
  return connectionSource.transaction(async (manager) => {
    await lockDailyUsage(manager);
    const [{ used, mine }] = await manager.query(
      `SELECT COUNT(*)::int
                + (SELECT COALESCE(SUM(analyses), 0)::int FROM deleted_usage WHERE ${TODAY}) AS used,
              (COUNT(*) FILTER (WHERE "userId" = $2))::int AS mine
         FROM video_processing_logs
        WHERE msg = $1 AND ${TODAY}`,
      [ANALYSIS, ctx.userId]
    );
    if (mine >= userDailyAnalyses()) return 'user';
    if (used >= dailyAnalyses()) return 'global';

    await manager.insert(VideoProcessingLogEntity, {
      correlationId: ctx.correlationId,
      videoId: ctx.videoId,
      userId: ctx.userId,
      videoUrl: ctx.videoUrl,
      stage: 'ai',
      event: 'started',
      msg: ANALYSIS,
      attempt: 1,
    });
    return 'ok';
  });
}
