import type { UpdateQueryBuilder } from 'typeorm';
import type { VideoEntity } from '../entities/Video';
import { VideoRepository } from '../repositories/video.repository';

// Every step of the pipeline moves a video with one conditional UPDATE. Whoever gets `false` lost the race to another
// request (a second tab, the reaper) and must stop.

type VideoUpdate = UpdateQueryBuilder<VideoEntity>;

// There is no heartbeat: only a write to the row moves "updatedAt". No function outlives the platform's 300 s
// (vercel.json), so a row nobody wrote for longer than that has nothing running behind it. A job queued at a provider
// is the provider's time, not ours.
export const STALE_AFTER_SECONDS = 360;
export const STALE_WITH_JOB_SECONDS = 1800;

/** A video with its transcript saved is not dead: the next status poll, or the daily sweep, starts its analysis. */
const WAITS_FOR_ANALYSIS = `status = 'transcribing' AND "lastStage" IS NOT DISTINCT FROM 'transcribed'`;
const UNTOUCHED = `"updatedAt" < now() - interval '${STALE_AFTER_SECONDS} seconds'`;

/** One condition for the claim and for the sweep's list, so both always agree on who is dead. */
const IS_DEAD = `status IN ('pending', 'transcribing', 'downloaded')
  AND NOT (${WAITS_FOR_ANALYSIS})
  AND "updatedAt" < now() - CASE
    WHEN transcription IS NULL AND ("supadataJobId" IS NOT NULL OR "transcriptionId" IS NOT NULL)
    THEN interval '${STALE_WITH_JOB_SECONDS} seconds' ELSE interval '${STALE_AFTER_SECONDS} seconds' END`;

async function claim(
  videoId: number,
  values: Partial<VideoEntity>,
  where: (update: VideoUpdate) => VideoUpdate
): Promise<boolean> {
  const update = VideoRepository.createQueryBuilder()
    .update()
    .set(values)
    .where('id = :videoId', { videoId });
  const result = await where(update).execute();
  return result.affected === 1;
}

export function claimForTranscription(videoId: number): Promise<boolean> {
  return claim(
    videoId,
    { status: 'transcribing', lastStage: 'transcribe' },
    (update) => update.andWhere(`status = 'pending'`)
  );
}

export function storeJob(
  videoId: number,
  job: Pick<VideoEntity, 'processingProvider'> &
    Partial<Pick<VideoEntity, 'supadataJobId' | 'transcriptionId'>>
): Promise<boolean> {
  return claim(videoId, { ...job, lastStage: 'job' }, (update) =>
    update.andWhere(`status = 'transcribing' AND "lastStage" = 'transcribe'`)
  );
}

export function saveTranscript(
  videoId: number,
  transcript: {
    text: string;
    segments: Array<{ time: string; text: string }>;
    provider: string;
    duration?: number;
    language: string;
  }
): Promise<boolean> {
  return claim(
    videoId,
    {
      transcription: transcript.text,
      dashboard: {
        transcript: transcript.segments,
        meta: { language: transcript.language },
      },
      processingProvider: transcript.provider,
      ...(transcript.duration && { duration: transcript.duration }),
      lastStage: 'transcribed',
    },
    (update) =>
      update.andWhere(
        `status = 'transcribing' AND ("lastStage" IS NULL OR "lastStage" NOT IN ('transcribed', 'ai', 'reaped'))`
      )
  );
}

export function claimForAnalysis(videoId: number): Promise<boolean> {
  return claim(videoId, { lastStage: 'ai' }, (update) =>
    update.andWhere(`status = 'transcribing' AND "lastStage" = 'transcribed'`)
  );
}

/** A video nobody has touched for longer than any step can run was abandoned by a killed function. */
export function claimStale(videoId: number): Promise<boolean> {
  return claim(
    videoId,
    { status: 'transcribing', lastStage: 'reaped' },
    (update) => update.andWhere(IS_DEAD)
  );
}

async function oldestWhere(condition: string, limit: number): Promise<number[]> {
  const rows: Array<{ id: number }> = await VideoRepository.query(
    `SELECT id FROM videos WHERE ${condition} ORDER BY "updatedAt", id LIMIT $1`,
    [limit]
  );
  return rows.map((row) => row.id);
}

/** The videos a claimStale would take now, oldest first. It claims nothing. */
export function findDead(limit: number): Promise<number[]> {
  return oldestWhere(IS_DEAD, limit);
}

/** The videos whose transcript is saved and whose analysis nobody came back to start, oldest first. */
export function findWaiting(limit: number): Promise<number[]> {
  return oldestWhere(`${WAITS_FOR_ANALYSIS} AND ${UNTOUCHED}`, limit);
}

export function completeVideo(
  videoId: number,
  values: Partial<VideoEntity>
): Promise<boolean> {
  return claim(
    videoId,
    { ...values, status: 'completed', lastStage: 'ai' },
    (update) => update.andWhere(`status = 'transcribing'`)
  );
}
