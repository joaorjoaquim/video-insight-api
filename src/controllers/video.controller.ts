import { FastifyRequest, FastifyReply } from 'fastify';
import { waitUntil } from '@vercel/functions';
import {
  createVideoWithCredits,
  getVideoById,
  getVideosByUserId,
  getVideoState,
  getProgress,
  getVideosCountByUserId,
  startVideoDownload,
  startAnalysis,
  reapVideo,
  pollJob,
  getFailedVideos,
  getVideoTrace,
} from '../services/video.service';
import { logVideoEvent } from '../lib/log-video-event';
import { runWithVideoContext } from '../lib/request-context';
import { buildPipelineContext } from '../lib/fail-video';
import { openShareOf } from '../services/share.service';
import { vdcEnabled } from '../services/transcript-providers';
import type { VideoState } from '../services/video-read.service';

const MAX_LIST = 100;
const REFUSAL_STATUS = {
  UNSUPPORTED_URL: 422,
  TOO_MANY_IN_PROGRESS: 429,
  INSUFFICIENT_CREDITS: 400,
} as const;

interface CreateVideoRequest {
  Body: {
    videoUrl: string;
    language?: 'pt-BR' | 'en';
  };
}

interface GetVideoRequest {
  Params: {
    id: string;
  };
}

interface GetUserVideosRequest {
  Querystring: {
    status?: string;
    limit?: string;
    offset?: string;
  };
}

interface ProcessVideoRequest {
  Params: {
    id: string;
  };
}

interface CheckStatusRequest {
  Params: {
    id: string;
  };
}

interface GetFailedVideosRequest {
  Querystring: {
    limit?: string;
    offset?: string;
  };
}

function isVercel(): boolean {
  return process.env.VERCEL === '1' || !!process.env.VERCEL_ENV;
}

function runInBackground(work: Promise<unknown>): void {
  const task = work.catch((error) => {
    logVideoEvent({
      stage: 'http',
      event: 'failed',
      msg: 'background_step_error',
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
    });
  });

  if (isVercel()) {
    waitUntil(task);
  }
}

/** Gives the video the next push its state asks for. Every step claims the row, so extra polls do nothing. */
async function advanceVideo(video: VideoState): Promise<void> {
  if (video.status === 'completed' || video.status === 'failed') return;

  if (video.status === 'pending') {
    runInBackground(startVideoDownload(video.id));
    return;
  }
  if (video.status === 'transcribing' && video.lastStage === 'transcribed') {
    runInBackground(startAnalysis(video.id));
    return;
  }
  if (await reapVideo(video.id)) return;

  const hasJob =
    !!video.supadataJobId || (!!video.transcriptionId && vdcEnabled());
  if (hasJob && video.lastStage !== 'ai' && video.lastStage !== 'reaped') {
    await pollJob(video.id);
    runInBackground(startAnalysis(video.id));
  }
}

export async function createVideoHandler(
  request: FastifyRequest<CreateVideoRequest>,
  reply: FastifyReply
) {
  try {
    const { videoUrl, language } = request.body;
    const userId = (request.user as any)?.userId;

    if (!userId) {
      return reply.status(401).send({ message: 'Authentication required' });
    }

    const result = await createVideoWithCredits(
      videoUrl,
      userId,
      language
    );

    if (result.ok === false) {
      return reply
        .status(REFUSAL_STATUS[result.code])
        .send({ message: result.message, code: result.code });
    }

    const { video, created } = result;

    if (created) {
      await logVideoEvent({
        ctx: buildPipelineContext(video),
        stage: 'http',
        event: 'completed',
        msg: 'video_create_accepted',
        outputSummary: { videoId: video.id },
      });
      runInBackground(startVideoDownload(video.id));
    }

    return reply.status(201).send({
      ...video,
      correlationId: video.correlationId,
      message: 'Video created and processing started',
    });
  } catch (error) {
    request.log.error({ err: error }, 'video_create_failed');
    return reply.status(400).send({ message: 'Failed to create video' });
  }
}

export async function getVideoHandler(
  request: FastifyRequest<GetVideoRequest>,
  reply: FastifyReply
) {
  try {
    const { id } = request.params;
    const userId = (request.user as any)?.userId;

    if (!userId) {
      return reply.status(401).send({ message: 'Authentication required' });
    }

    const video = await getVideoById(parseInt(id));

    if (!video) {
      return reply.status(404).send({ message: 'Video not found' });
    }

    if (video.userId !== userId) {
      return reply.status(403).send({ message: 'Access denied' });
    }

    let response = { ...video } as Record<string, unknown>;
    if (
      video.dashboard &&
      typeof video.dashboard === 'object' &&
      video.status === 'completed'
    ) {
      response = {
        ...video,
        correlationId: video.correlationId,
        summary: video.dashboard.summary,
        insights: video.dashboard.insights,
        transcript: video.dashboard.transcript,
        mindMap: video.dashboard.mindMap,
        meta: video.dashboard.meta,
        analysisVersion: video.dashboard.meta?.promptVersion,
      };
    }
    response.shareId = await openShareOf(video.id);
    // The same speech twice doubles the answer; the plain text is only for videos without timed lines.
    if (video.dashboard?.transcript?.length) delete response.transcription;

    return reply.send(response);
  } catch (error) {
    request.log.error({ err: error }, 'video_get_failed');
    return reply.status(500).send({ message: 'Failed to get video' });
  }
}

export async function getUserVideosHandler(
  request: FastifyRequest<GetUserVideosRequest>,
  reply: FastifyReply
) {
  try {
    const userId = (request.user as any)?.userId;
    const { status, limit, offset } = request.query;

    if (!userId) {
      return reply.status(401).send({ message: 'Authentication required' });
    }

    const videos = await getVideosByUserId(
      userId,
      status,
      Math.min(limit ? parseInt(limit) : MAX_LIST, MAX_LIST),
      offset ? parseInt(offset) : undefined
    );

    const totalCount = await getVideosCountByUserId(userId, status);

    return reply.send({
      videos,
      pagination: {
        total: totalCount,
        limit: limit ? parseInt(limit) : videos.length,
        offset: offset ? parseInt(offset) : 0,
      },
    });
  } catch (error) {
    request.log.error({ err: error }, 'video_list_failed');
    return reply.status(500).send({ message: 'Failed to get user videos' });
  }
}

export async function checkVideoStatusHandler(
  request: FastifyRequest<CheckStatusRequest>,
  reply: FastifyReply
) {
  try {
    const { id } = request.params;
    const userId = (request.user as any)?.userId;

    if (!userId) {
      return reply.status(401).send({ message: 'Authentication required' });
    }

    const video = await getVideoState(parseInt(id));

    if (!video) {
      return reply.status(404).send({ message: 'Video not found' });
    }

    if (video.userId !== userId) {
      return reply.status(403).send({ message: 'Access denied' });
    }

    const headerCorrelationId = request.headers['x-correlation-id'];
    if (video.correlationId) {
      const ctx = buildPipelineContext(video);
      await runWithVideoContext(ctx, async () => {
        await logVideoEvent({
          ctx,
          stage: 'http',
          event: 'started',
          msg: 'status_poll_received',
          inputSummary: {
            statusBefore: video.status,
            headerCorrelationId:
              typeof headerCorrelationId === 'string'
                ? headerCorrelationId
                : undefined,
          },
        });
      });
    }

    try {
      await advanceVideo(video);
    } catch (error) {
      request.log.error({ err: error, videoId: video.id }, 'video_advance_failed');
    }

    const updatedVideo = await getVideoState(parseInt(id));

    return reply.send({
      ...updatedVideo,
      ...(await getProgress(updatedVideo)),
      message: `Video status: ${updatedVideo.status}`,
    });
  } catch (error) {
    request.log.error({ err: error }, 'video_status_failed');
    return reply.status(500).send({ message: 'Failed to check video status' });
  }
}

export async function processVideoHandler(
  request: FastifyRequest<ProcessVideoRequest>,
  reply: FastifyReply
) {
  try {
    const { id } = request.params;
    const userId = (request.user as any)?.userId;

    if (!userId) {
      return reply.status(401).send({ message: 'Authentication required' });
    }

    const video = await getVideoState(parseInt(id));

    if (!video) {
      return reply.status(404).send({ message: 'Video not found' });
    }

    if (video.userId !== userId) {
      return reply.status(403).send({ message: 'Access denied' });
    }

    runInBackground(startVideoDownload(video.id));

    return reply.status(202).send({
      message: 'Video processing started',
      videoId: parseInt(id),
      correlationId: video.correlationId,
    });
  } catch (error) {
    request.log.error({ err: error }, 'video_process_start_failed');
    return reply.status(500).send({ message: 'Failed to start video processing' });
  }
}

export async function getFailedVideosHandler(
  request: FastifyRequest<GetFailedVideosRequest>,
  reply: FastifyReply
) {
  try {
    const userId = (request.user as any)?.userId;
    const { limit, offset } = request.query;

    if (!userId) {
      return reply.status(401).send({ message: 'Authentication required' });
    }

    const result = await getFailedVideos(
      userId,
      limit ? parseInt(limit) : 50,
      offset ? parseInt(offset) : 0
    );

    return reply.send({
      videos: result.videos,
      pagination: {
        total: result.total,
        limit: limit ? parseInt(limit) : 50,
        offset: offset ? parseInt(offset) : 0,
      },
      errorSummary: result.errorSummary,
    });
  } catch (error) {
    request.log.error({ err: error }, 'video_failed_list_failed');
    return reply.status(500).send({ message: 'Failed to get failed videos' });
  }
}

export async function getVideoTraceHandler(
  request: FastifyRequest<GetVideoRequest>,
  reply: FastifyReply
) {
  try {
    const userId = (request.user as any)?.userId;
    const videoId = parseInt(request.params.id);

    if (!userId) {
      return reply.status(401).send({ message: 'Authentication required' });
    }

    const video = await getVideoState(videoId);
    if (!video) {
      return reply.status(404).send({ message: 'Video not found' });
    }
    if (video.userId !== userId) {
      return reply.status(403).send({ message: 'Access denied' });
    }

    const trace = await getVideoTrace(videoId);
    return reply.send(trace);
  } catch (error) {
    request.log.error({ err: error }, 'video_trace_failed');
    return reply.status(500).send({ message: 'Failed to get video trace' });
  }
}
