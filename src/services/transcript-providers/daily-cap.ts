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
 * let the call through. A failed transcription keeps what Google heard, since it may have been counted there;
 * `releaseDailyMinutes` takes out what it never heard.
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
 * Takes out of the video's reservation the seconds Google was never asked, or refused, to hear. A new row with a
 * negative amount: nothing is edited. It carries the reservation's own date, so a release after midnight lowers the
 * day it belongs to and never the new one, and it is bounded by what was reserved. A video has one attempt, so one
 * release; the NOT EXISTS is a second line, not a lock.
 */
export async function releaseDailyMinutes(
  ctx: VideoPipelineContext,
  seconds: number
): Promise<void> {
  if (seconds <= 0) return;
  await connectionSource.query(
    `INSERT INTO video_processing_logs
            ("correlationId", "videoId", "userId", "videoUrl", stage, event, msg, provider, attempt, "outputSummary", "createdAt")
     SELECT r."correlationId", r."videoId", r."userId", r."videoUrl", 'transcribe', 'completed', r.msg, 'gemini', 1,
            jsonb_build_object('seconds', -LEAST($3::int, (r."outputSummary"->>'seconds')::int), 'released', true),
            r."createdAt"
       FROM video_processing_logs r
      WHERE r."videoId" = $1 AND r.msg = $2 AND (r."outputSummary"->>'seconds')::int > 0
        AND NOT EXISTS (
          SELECT 1 FROM video_processing_logs done
           WHERE done."videoId" = $1 AND done.msg = $2 AND (done."outputSummary"->>'seconds')::int < 0)
      ORDER BY r.id DESC
      LIMIT 1`,
    [ctx.videoId, RESERVED, seconds]
  );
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
