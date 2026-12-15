import { connectionSource } from '../config/db.config';
import {
  CreditTransactionEntity,
  TransactionStatus,
  TransactionType,
} from '../entities/CreditTransaction';
import { UserEntity } from '../entities/User';
import { VideoEntity } from '../entities/Video';
import { logVideoEvent } from './log-video-event';
import type { FailVideoOptions, VideoPipelineContext } from './video-types';

/**
 * Marks a video as failed and gives the submission's credits back, both or neither. A video that already finished is
 * left alone, so concurrent callers refund once. If this throws, the video stays unfinished and the reaper retries.
 */
export async function failVideo(
  ctx: VideoPipelineContext,
  options: FailVideoOptions
): Promise<boolean> {
  const { stage, code, message, refund = true, onlyIfWaiting } = options;

  const failed = await connectionSource.transaction(async (manager) => {
    const update = manager
      .createQueryBuilder()
      .update(VideoEntity)
      .set({
        status: 'failed',
        errorMessage: message,
        failureStage: stage,
        failureCode: code,
        lastStage: stage,
      })
      .where('id = :videoId', { videoId: ctx.videoId })
      .andWhere(`status NOT IN ('completed', 'failed')`);
    if (onlyIfWaiting) {
      update.andWhere(
        `("lastStage" IS NULL OR "lastStage" NOT IN ('transcribed', 'ai', 'reaped'))`
      );
    }
    const { affected } = await update.execute();
    if (affected !== 1) return false;
    if (!refund) return true;

    const submission = await manager.findOne(CreditTransactionEntity, {
      where: {
        userId: ctx.userId,
        referenceId: ctx.videoId.toString(),
        referenceType: 'video_submission_estimated',
      },
      order: { createdAt: 'DESC' },
    });
    if (!submission) return true;

    const amount = Math.abs(submission.amount);
    await manager.insert(CreditTransactionEntity, {
      userId: ctx.userId,
      amount,
      type: TransactionType.REFUND,
      status: TransactionStatus.COMPLETED,
      description: `Refund: ${message}`,
      referenceId: ctx.videoId.toString(),
      referenceType: `${stage}_refund`,
      videoId: ctx.videoId,
    });
    await manager.increment(UserEntity, { id: ctx.userId }, 'credits', amount);
    return true;
  });

  if (failed) {
    await logVideoEvent({
      ctx,
      stage: stage === 'unknown' ? 'db' : stage,
      event: 'failed',
      msg: 'video_processing_failed',
      errorCode: code,
      errorMessage: message,
      outputSummary: { failureStage: stage, failureCode: code },
    });
  }
  return failed;
}

export function buildPipelineContext(video: {
  id: number;
  userId: number;
  videoUrl: string;
  title?: string | null;
  correlationId?: string | null;
}): VideoPipelineContext {
  if (!video.correlationId) {
    throw new Error('Video missing correlationId');
  }
  return {
    correlationId: video.correlationId,
    videoId: video.id,
    userId: video.userId,
    videoUrl: video.videoUrl,
    videoTitle: video.title,
  };
}
