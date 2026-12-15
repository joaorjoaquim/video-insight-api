import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ShareReport } from '../schemas/share.schema';
import {
  closeShare,
  openShare,
  readShared,
  reportShare,
  type ShareRefusal,
} from '../services/share.service';
import { getVideoState } from '../services/video.service';

const REFUSALS: Record<ShareRefusal, [status: number, message: string]> = {
  NOT_SHAREABLE: [409, 'This summary cannot be shared yet'],
  SHARE_BLOCKED: [403, 'The summary of this video was taken down'],
  SHARE_LIMIT: [429, 'Too many new links today'],
  VIDEO_NOT_PUBLIC: [422, 'This video is not public on YouTube'],
  YOUTUBE_UNREACHABLE: [503, 'YouTube did not answer'],
};

type VideoRequest = FastifyRequest<{ Params: { id: string } }>;

/** The video in the address, if it belongs to whoever asks. Otherwise it answers, and returns null. */
async function ownVideo(request: VideoRequest, reply: FastifyReply) {
  const { userId } = request.user as { userId: number };
  const videoId = Number(request.params.id);
  const video = await getVideoState(videoId);
  if (!video) {
    await reply.status(404).send({ message: 'Video not found' });
    return null;
  }
  if (video.userId !== userId) {
    await reply.status(403).send({ message: 'Access denied' });
    return null;
  }
  return { videoId, userId };
}

export async function openShareHandler(request: VideoRequest, reply: FastifyReply) {
  const own = await ownVideo(request, reply);
  if (!own) return reply;

  const result = await openShare(own.videoId, own.userId);
  if ('refused' in result) {
    const [status, message] = REFUSALS[result.refused];
    return reply.status(status).send({ message, code: result.refused });
  }
  return reply
    .status(result.created ? 201 : 200)
    .send({ shareId: result.shareId });
}

export async function closeShareHandler(request: VideoRequest, reply: FastifyReply) {
  const own = await ownVideo(request, reply);
  if (!own) return reply;
  return reply.send({ purged: await closeShare(own.videoId) });
}

type ShareRequest = FastifyRequest<{ Params: { shareId: string } }>;

export async function getSharedHandler(request: ShareRequest, reply: FastifyReply) {
  const shared = await readShared(request.params.shareId);
  if (shared === 'missing') return reply.status(404).send({ message: 'Link not found' });
  if (shared === 'gone') {
    return reply
      .status(410)
      .send({ message: 'This link was closed', code: 'GONE' });
  }
  return reply.send(shared);
}

export async function reportShareHandler(request: ShareRequest, reply: FastifyReply) {
  const result = await reportShare(
    request.params.shareId,
    request.body as ShareReport
  );
  if (result === 'missing') return reply.status(404).send({ message: 'Link not found' });
  if (result === 'too_many') {
    return reply
      .status(429)
      .send({ message: 'Too many reports', code: 'RATE_LIMITED' });
  }
  return reply.status(202).send({ ok: true });
}
