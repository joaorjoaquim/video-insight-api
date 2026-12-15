import { connectionSource } from '../config/db.config';
import type { VideoEntity } from '../entities/Video';
import { VideoRepository } from '../repositories/video.repository';

// What the list and the status show. Transcripts and analyses stay in the database: they are most of a row's weight.
export const SUMMARY_COLUMNS = [
  'id',
  'userId',
  'videoUrl',
  'videoId',
  'title',
  'thumbnail',
  'duration',
  'status',
  'errorMessage',
  'failureCode',
  'createdAt',
  'updatedAt',
] as const satisfies ReadonlyArray<keyof VideoEntity>;

const STATE_COLUMNS = [
  ...SUMMARY_COLUMNS,
  'correlationId',
  'lastStage',
  'supadataJobId',
  'transcriptionId',
] as const satisfies ReadonlyArray<keyof VideoEntity>;

export type VideoState = Pick<VideoEntity, (typeof STATE_COLUMNS)[number]>;

export async function getVideoState(id: number): Promise<VideoState | null> {
  return VideoRepository.findOne({
    select: [...STATE_COLUMNS],
    where: { id },
  });
}

export interface VideoProgress {
  step?: 'queued' | 'transcribing' | 'analyzing';
  progress?: number;
}

/** How far a video is, from what has actually been done: windows transcribed, then time into the analysis. */
export async function getProgress(video: VideoState): Promise<VideoProgress> {
  if (video.status === 'completed') return { progress: 100 };
  if (video.status === 'failed') return {};
  if (video.status === 'pending') return { step: 'queued', progress: 3 };
  if (video.status !== 'transcribing') {
    return { step: 'transcribing', progress: 8 };
  }

  switch (video.lastStage) {
    case 'transcribe':
      return { step: 'transcribing', progress: await windowsProgress(video) };
    case 'job':
      return {
        step: 'transcribing',
        progress: Math.max(40, await windowsProgress(video)),
      };
    case 'transcribed':
      return { step: 'analyzing', progress: 72 };
    case 'ai':
      return { step: 'analyzing', progress: await analysisProgress(video.id) };
    case 'reaped':
      return { step: 'analyzing', progress: 95 };
    default:
      return { step: 'transcribing', progress: 8 };
  }
}

async function windowsProgress(video: VideoState): Promise<number> {
  if (!video.duration) return 8;
  // A window asked for again in the right language is logged twice, hence one row per start.
  const [{ covered }] = await connectionSource.query(
    `SELECT COALESCE(SUM(window_end - window_start), 0)::float AS covered
       FROM (
         SELECT DISTINCT ON (("outputSummary"->>'start')::int)
                ("outputSummary"->>'start')::int AS window_start,
                COALESCE(("outputSummary"->>'end')::float, $2) AS window_end
           FROM video_processing_logs
          WHERE "videoId" = $1 AND msg = 'gemini_window_ok'
       ) done`,
    [video.id, video.duration]
  );
  return 8 + Math.round(62 * Math.min(1, covered / video.duration));
}

async function analysisProgress(videoId: number): Promise<number> {
  const [row] = await connectionSource.query(
    `SELECT EXTRACT(EPOCH FROM now() - "updatedAt")::float AS seconds FROM videos WHERE id = $1`,
    [videoId]
  );
  return 75 + Math.min(20, Math.max(0, Math.round((row.seconds / 15) * 20)));
}
