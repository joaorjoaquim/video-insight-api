import { captionsEnabled } from '../../config/pipeline-limits';
import type { VideoPipelineContext } from '../../lib/video-types';
import { logVideoEvent } from '../../lib/log-video-event';
import type { TranscriptResult, TranscriptSegment } from './types';

const SUPADATA_BASE = 'https://api.supadata.ai/v1';
const TIMEOUT_MS = 15_000;

interface SupadataSegment {
  text: string;
  offset?: number; // milliseconds
  duration?: number; // milliseconds
}

type SupadataContent = string | SupadataSegment[];

interface SupadataTranscriptResponse {
  content?: SupadataContent;
  lang?: string;
  jobId?: string;
}

interface SupadataJobResponse {
  status: string;
  content?: SupadataContent;
  error?: string;
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function flattenContent(content?: SupadataContent): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  return content.map((c) => c.text).join(' ');
}

function extractSegments(
  content?: SupadataContent
): TranscriptSegment[] | undefined {
  if (!content || typeof content === 'string') return undefined;
  const withOffset = content.filter((c) => c.offset !== undefined);
  if (!withOffset.length) return undefined;
  return withOffset.map((c) => ({
    time: formatTime((c.offset ?? 0) / 1000),
    text: c.text.trim(),
  }));
}

/**
 * Existing captions only (`mode=native`): generated transcripts are a paid quota there. `busy` means the service was
 * at its limit or did not answer, which says nothing about the video.
 */
export async function supadataCaptions(
  ctx: VideoPipelineContext
): Promise<
  TranscriptResult | { pending: true; jobId: string } | { busy: true } | null
> {
  const apiKey = process.env.SUPADATA_API_KEY;
  if (!apiKey || !captionsEnabled()) return null;

  const start = Date.now();
  const params = new URLSearchParams({
    url: ctx.videoUrl,
    text: 'false',
    mode: 'native',
  });

  try {
    const res = await fetch(`${SUPADATA_BASE}/transcript?${params}`, {
      headers: { 'x-api-key': apiKey },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = res.ok
      ? ((await res.json()) as SupadataTranscriptResponse)
      : null;
    const text = flattenContent(data?.content);
    const queued = res.status === 202 && !!data?.jobId;

    await logVideoEvent({
      ctx,
      stage: 'fallback',
      event: text || queued ? 'completed' : 'failed',
      msg: queued
        ? 'supadata_job_queued'
        : text
          ? 'supadata_transcript_ok'
          : 'supadata_transcript_failed',
      provider: 'supadata',
      durationMs: Date.now() - start,
      httpStatus: res.status,
      outputSummary: { textLength: text.length, jobId: data?.jobId },
      errorCode: text || queued ? undefined : 'SUPADATA_FAILED',
    });

    if (queued) return { pending: true, jobId: data.jobId };
    if (res.status === 429 || res.status >= 500) return { busy: true };
    if (!text) return null;
    return {
      text,
      segments: extractSegments(data.content),
      provider: 'supadata',
    };
  } catch (error) {
    await logVideoEvent({
      ctx,
      stage: 'fallback',
      event: 'failed',
      msg: 'supadata_transcript_failed',
      provider: 'supadata',
      durationMs: Date.now() - start,
      errorCode: 'SUPADATA_FAILED',
      errorMessage: error instanceof Error ? error.message : 'Request failed',
    });
    return { busy: true };
  }
}

/** One status check of a queued job. Anything that is not an answer about the job itself leaves it pending. */
export async function pollSupadataJob(
  ctx: VideoPipelineContext,
  jobId: string
): Promise<TranscriptResult | 'pending' | 'failed'> {
  const apiKey = process.env.SUPADATA_API_KEY;
  if (!apiKey) return 'pending';

  const start = Date.now();
  let res: Response;
  let data: SupadataJobResponse;
  try {
    res = await fetch(
      `${SUPADATA_BASE}/transcript/${encodeURIComponent(jobId)}`,
      {
        headers: { 'x-api-key': apiKey },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }
    );
    if (!res.ok) return 'pending';
    data = (await res.json()) as SupadataJobResponse;
  } catch {
    return 'pending';
  }

  await logVideoEvent({
    ctx,
    stage: 'poll',
    event: 'completed',
    msg: 'supadata_job_poll',
    provider: 'supadata',
    durationMs: Date.now() - start,
    httpStatus: res.status,
    outputSummary: { status: data.status, jobId },
  });

  if (data.status === 'failed') return 'failed';
  if (data.status !== 'completed') return 'pending';

  const text = flattenContent(data.content);
  if (!text) return 'failed';
  return {
    text,
    segments: extractSegments(data.content),
    provider: 'supadata',
    supadataJobId: jobId,
  };
}
