import type { EntityManager } from 'typeorm';
import { connectionSource } from '../config/db.config';
import {
  CreditTransactionEntity,
  TransactionStatus,
  TransactionType,
} from '../entities/CreditTransaction';
import { UserEntity } from '../entities/User';
import { VideoEntity } from '../entities/Video';
import { buildPipelineContext } from '../lib/fail-video';
import { generateCorrelationId } from '../lib/generate-correlation-id';
import { logVideoEvent } from '../lib/log-video-event';
import { extractYouTubeId, vdcEnabled } from './transcript-providers';

// The duration is only known after submission, so every video costs the same.
export const VIDEO_PRICE = 5;
const MAX_IN_PROGRESS = 3;
const SUBMISSION_LOCK = 160_602;

export const lockSubmissions = (manager: EntityManager, userId: number) =>
  manager.query('SELECT pg_advisory_xact_lock($1, $2)', [
    SUBMISSION_LOCK,
    userId,
  ]);

type RefusalCode =
  | 'UNSUPPORTED_URL'
  | 'TOO_MANY_IN_PROGRESS'
  | 'INSUFFICIENT_CREDITS';

export type SubmissionResult =
  | { ok: true; video: VideoEntity; created: boolean }
  | { ok: false; code: RefusalCode; message: string };

const refuse = (code: RefusalCode, message: string): SubmissionResult => ({
  ok: false,
  code,
  message,
});

/**
 * Charges and creates a video, all or nothing. One user's submissions run one at a time (advisory lock), so parallel
 * requests can neither spend the same credits twice nor get past the limit of videos in progress. Sending a link that
 * is already being processed returns that video without charging again.
 */
export async function createVideoWithCredits(
  videoUrl: string,
  userId: number,
  language: 'pt-BR' | 'en' = 'pt-BR'
): Promise<SubmissionResult> {
  const youtubeId = extractYouTubeId(videoUrl);
  if (!youtubeId && !vdcEnabled()) {
    return refuse(
      'UNSUPPORTED_URL',
      'Only YouTube links are supported for now'
    );
  }

  const result = await connectionSource.transaction(
    async (manager): Promise<SubmissionResult> => {
      await lockSubmissions(manager, userId);

      const inProgress = await manager
        .createQueryBuilder(VideoEntity, 'video')
        .where('video.userId = :userId', { userId })
        .andWhere(`video.status NOT IN ('completed', 'failed')`)
        .andWhere(`video.createdAt > now() - interval '1 hour'`)
        .getMany();
      const same = inProgress.find(
        (video) => youtubeId !== null && video.videoId === youtubeId
      );
      if (same) return { ok: true, video: same, created: false };
      if (inProgress.length >= MAX_IN_PROGRESS) {
        return refuse(
          'TOO_MANY_IN_PROGRESS',
          'Wait for one of your videos to finish'
        );
      }

      const debit = await manager
        .createQueryBuilder()
        .update(UserEntity)
        .set({ credits: () => `credits - ${VIDEO_PRICE}` })
        .where('id = :userId AND credits >= :price', {
          userId,
          price: VIDEO_PRICE,
        })
        .execute();
      if (debit.affected !== 1) {
        return refuse('INSUFFICIENT_CREDITS', 'Insufficient credits');
      }

      const video = await manager.save(
        manager.create(VideoEntity, {
          videoUrl,
          userId,
          videoId: youtubeId,
          dashboard: { meta: { language } },
          status: 'pending',
          correlationId: generateCorrelationId(),
          creditsCost: VIDEO_PRICE,
          attemptCount: 0,
        })
      );
      await manager.insert(CreditTransactionEntity, {
        userId,
        amount: -VIDEO_PRICE,
        type: TransactionType.SPEND,
        status: TransactionStatus.COMPLETED,
        description: 'Video submission (estimated)',
        referenceId: video.id.toString(),
        referenceType: 'video_submission_estimated',
        videoId: video.id,
      });
      return { ok: true, video, created: true };
    }
  );

  // After the commit: the log row points at the video through another connection.
  if (result.ok === true && result.created) {
    await logVideoEvent({
      ctx: buildPipelineContext(result.video),
      stage: 'credits',
      event: 'completed',
      msg: 'video_created',
      outputSummary: { estimatedCredits: VIDEO_PRICE },
    });
  }
  return result;
}
