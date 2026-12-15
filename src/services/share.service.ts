import { randomInt } from 'crypto';
import { QueryFailedError, type EntityManager } from 'typeorm';
import { connectionSource } from '../config/db.config';
import logger from '../config/logger';
import { ShareReportEntity } from '../entities/ShareReport';
import { VideoShareEntity } from '../entities/VideoShare';
import type { PublicSummary, ShareReport } from '../schemas/share.schema';
import { youtubeOEmbed } from './transcript-providers/gemini.provider';

// No "-" or "_": some apps cut them at the end of a link.
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const ID_LENGTH = 16;
const ID = new RegExp(`^[A-Za-z0-9]{${ID_LENGTH}}$`);

const NEW_LINKS_A_DAY = 20;
const REPORTS_AN_HOUR = 5;
const REPORTS_A_DAY = 100;
const QUOTES_PER_PART = 2;
const WORDS_PER_QUOTE = 20;
const PURGE_LIMIT_MS = 3_000;

const newId = () =>
  Array.from({ length: ID_LENGTH }, () => LETTERS[randomInt(LETTERS.length)]).join('');

const query = (sql: string, args: unknown[]) =>
  connectionSource.query(sql, args);

export async function openShareOf(videoId: number): Promise<string | undefined> {
  const [share] = await query(
    `SELECT id FROM video_shares WHERE "videoId" = $1 AND "revokedAt" IS NULL`,
    [videoId]
  );
  return share?.id;
}

export type ShareRefusal =
  | 'NOT_SHAREABLE'
  | 'SHARE_BLOCKED'
  | 'SHARE_LIMIT'
  | 'VIDEO_NOT_PUBLIC'
  | 'YOUTUBE_UNREACHABLE';

/** Opens the link of a video, or answers with the one already open. The caller has checked whose video it is. */
export async function openShare(
  videoId: number,
  userId: number
): Promise<
  { shareId: string; created: boolean } | { refused: ShareRefusal }
> {
  const [video] = await query(
    `SELECT "videoId" AS "youtubeId",
            status = 'completed'
              AND COALESCE((dashboard->'meta'->>'promptVersion')::int, 1) >= 2
              AND COALESCE(dashboard->'summary'->>'text', '') <> ''
              AND COALESCE(jsonb_array_length(dashboard->'insights'->'sections'), 0) > 0 AS "isShareable",
            EXISTS (SELECT 1 FROM video_shares s WHERE s."youtubeId" = videos."videoId" AND s.blocked) AS "isBlocked",
            (SELECT count(*)::int FROM video_shares s JOIN videos v ON v.id = s."videoId"
              WHERE v."userId" = $2 AND s."createdAt" > now() - interval '24 hours') AS "linksToday"
       FROM videos WHERE id = $1`,
    [videoId, userId]
  );
  if (!video?.isShareable || !video.youtubeId) return { refused: 'NOT_SHAREABLE' };
  if (video.isBlocked) return { refused: 'SHARE_BLOCKED' };

  const open = await openShareOf(videoId);
  if (open) return { shareId: open, created: false };
  if (video.linksToday >= NEW_LINKS_A_DAY) return { refused: 'SHARE_LIMIT' };

  const page = await youtubeOEmbed(video.youtubeId);
  if ([400, 401, 403, 404].includes(page.status)) return { refused: 'VIDEO_NOT_PUBLIC' };
  if (page.status !== 200) return { refused: 'YOUTUBE_UNREACHABLE' };

  const shareId = newId();
  try {
    await connectionSource.getRepository(VideoShareEntity).insert({
      id: shareId,
      videoId,
      youtubeId: video.youtubeId,
      channelName: page.channelName ?? '',
      channelUrl: page.channelUrl ?? null,
    });
  } catch (error) {
    // Two presses at once: the index lets one in, and both get it.
    const isTaken =
      error instanceof QueryFailedError && error.driverError?.code === '23505';
    const first = isTaken ? await openShareOf(videoId) : undefined;
    if (!first) throw error;
    return { shareId: first, created: false };
  }
  logger.info({ videoId }, 'share_opened');
  return { shareId, created: true };
}

/** Asks the site to drop its copy of the page. The site checks here that the link is closed, so it needs no secret. */
export async function purge(shareId: string): Promise<boolean> {
  try {
    const { status } = await fetch(
      `${process.env.FRONTEND_URL || 'http://localhost:3000'}/api/shared/${shareId}/purge`,
      { method: 'POST', signal: AbortSignal.timeout(PURGE_LIMIT_MS) }
    );
    if (status !== 200) logger.warn({ status }, 'share_purge_refused');
    return status === 200;
  } catch (error) {
    logger.warn({ err: error }, 'share_purge_failed');
    return false;
  }
}

/** Closes the link for good. False when a copy of the page may still show for a few minutes. */
export async function closeShare(videoId: number): Promise<boolean> {
  const open = await openShareOf(videoId);
  if (!open) return true;
  await query(`UPDATE video_shares SET "revokedAt" = now() WHERE id = $1`, [open]);
  logger.info({ videoId }, 'share_closed');
  return purge(open);
}

/** Closes every open link of a person. The caller purges the pages once its transaction is through. */
export async function closeSharesOf(
  manager: EntityManager,
  userId: number
): Promise<string[]> {
  const [closed] = await manager.query(
    `UPDATE video_shares s SET "revokedAt" = now() FROM videos v
      WHERE v.id = s."videoId" AND v."userId" = $1 AND s."revokedAt" IS NULL RETURNING s.id`,
    [userId]
  );
  return closed.map(({ id }: { id: string }) => id);
}

function shorten(quote: string): string {
  const words = quote.trim().split(/\s+/);
  return words.length > WORDS_PER_QUOTE
    ? `${words.slice(0, WORDS_PER_QUOTE).join(' ')}…`
    : words.join(' ');
}

interface StoredSection {
  title: string;
  startSeconds?: number | null;
  items?: Array<{
    label: string;
    text: string;
    startSeconds?: number | null;
    evidence?: string | null;
  }>;
}

interface SharedRow {
  isOpen: boolean;
  title: string | null;
  youtubeId: string;
  duration: number | null;
  language: string | null;
  channelName: string;
  channelUrl: string | null;
  summary: { thesis?: string; text?: string; topics?: string[] };
  sections: StoredSection[];
}

/** Built field by field, so that nothing new in the analysis goes out by itself. */
export function toPublicSummary(row: SharedRow): PublicSummary {
  return {
    title: row.title ?? '',
    youtubeId: row.youtubeId,
    duration: row.duration ?? undefined,
    language: row.language === 'en' ? 'en' : 'pt-BR',
    channel: {
      name: row.channelName,
      url: row.channelUrl?.startsWith('https://www.youtube.com/')
        ? row.channelUrl
        : undefined,
    },
    summary: {
      thesis: row.summary.thesis ?? '',
      text: row.summary.text ?? '',
      topics: row.summary.topics ?? [],
    },
    sections: row.sections.map(({ title, startSeconds, items = [] }) => {
      const quoted = items.filter((item) => item.evidence).slice(0, QUOTES_PER_PART);
      return {
        title,
        startSeconds: startSeconds ?? undefined,
        items: items.map((item) => ({
          label: item.label,
          text: item.text,
          startSeconds: item.startSeconds ?? undefined,
          evidence: quoted.includes(item) ? shorten(item.evidence!) : undefined,
        })),
      };
    }),
  };
}

/** What a visitor gets. The transcript does not leave the database. */
export async function readShared(
  shareId: string
): Promise<PublicSummary | 'missing' | 'gone'> {
  if (!ID.test(shareId)) return 'missing';
  const [row]: SharedRow[] = await query(
    `SELECT s."revokedAt" IS NULL AND v.id IS NOT NULL AS "isOpen",
            v.title, s."youtubeId", v.duration, s."channelName", s."channelUrl",
            v.dashboard->'summary' AS summary,
            v.dashboard->'insights'->'sections' AS sections,
            v.dashboard->'meta'->>'language' AS language
       FROM video_shares s LEFT JOIN videos v ON v.id = s."videoId"
      WHERE s.id = $1`,
    [shareId]
  );
  if (!row) return 'missing';
  return row.isOpen && row.summary && row.sections ? toPublicSummary(row) : 'gone';
}

/** Keeps what a visitor reported. It changes nothing by itself: a person reads it. */
export async function reportShare(
  shareId: string,
  { reason, message, contact }: ShareReport
): Promise<'kept' | 'missing' | 'too_many'> {
  if (!ID.test(shareId)) return 'missing';
  const [seen] = await query(
    `SELECT EXISTS (SELECT 1 FROM video_shares WHERE id = $1) AS exists,
            count(*) FILTER (WHERE "shareId" = $1 AND "createdAt" > now() - interval '1 hour')::int AS "lastHour",
            count(*)::int AS "lastDay"
       FROM share_reports WHERE "createdAt" > now() - interval '1 day'`,
    [shareId]
  );
  if (!seen.exists) return 'missing';
  if (seen.lastHour >= REPORTS_AN_HOUR || seen.lastDay >= REPORTS_A_DAY) return 'too_many';

  await connectionSource.getRepository(ShareReportEntity).insert({
    shareId,
    reason,
    message: message.trim(),
    contact: contact?.trim() || null,
  });
  logger.warn({ reason }, 'share_reported');
  return 'kept';
}

/** A year, as the privacy page says. */
export async function deleteOldReports(): Promise<void> {
  await connectionSource.query(
    `DELETE FROM share_reports WHERE "createdAt" < now() - interval '12 months'`
  );
}
