import { connectionSource } from '../../config/db.config';
import { dailyCapMinutes } from '../../config/pipeline-limits';
import { VideoProcessingLogEntity } from '../../entities/VideoProcessingLog';
import type { VideoPipelineContext } from '../../lib/video-types';

const RESERVED = 'gemini_minutes_reserved';
const LOCK_KEY = 160_601;

/**
 * Reserves video seconds of today's paid budget, or returns false when they do not fit. It writes the row itself
 * because logVideoEvent hides insert errors: a reservation that is not stored must throw, never let the call through.
 * The reservation stays when the transcription fails, since its tokens may have been billed.
 */
export async function reserveDailyMinutes(
  ctx: VideoPipelineContext,
  seconds: number
): Promise<boolean> {
  return connectionSource.transaction(async (manager) => {
    await manager.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
    const [{ used }] = await manager.query(
      `SELECT COALESCE(SUM(("outputSummary"->>'seconds')::int), 0)::int AS used
         FROM video_processing_logs
        WHERE msg = $1 AND "createdAt" >= date_trunc('day', now())`,
      [RESERVED]
    );
    if (used + seconds > dailyCapMinutes() * 60) return false;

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
    return true;
  });
}
