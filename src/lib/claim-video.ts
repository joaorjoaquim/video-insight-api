import type { UpdateQueryBuilder } from 'typeorm';
import type { VideoEntity } from '../entities/Video';
import { VideoRepository } from '../repositories/video.repository';

// Every step of the pipeline moves a video with one conditional UPDATE. Whoever gets `false` lost the race to another
// request (a second tab, the reaper) and must stop.

type VideoUpdate = UpdateQueryBuilder<VideoEntity>;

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
    (update) =>
      update.andWhere(
        `status IN ('transcribing', 'downloaded')
         AND "lastStage" IS DISTINCT FROM 'transcribed'
         AND "updatedAt" < now() - CASE
           WHEN transcription IS NULL AND ("supadataJobId" IS NOT NULL OR "transcriptionId" IS NOT NULL)
           THEN interval '30 minutes' ELSE interval '15 minutes' END`
      )
  );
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
