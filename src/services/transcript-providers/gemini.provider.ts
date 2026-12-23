import type { VideoPipelineContext } from '../../lib/video-types';
import { logVideoEvent } from '../../lib/log-video-event';
import type { TranscriptResult, TranscriptSegment } from './types';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const FRAMES_PER_SECOND = 0.05;

// Measured on gemini-3.5-flash-lite at 0.05 fps (docs D-032). Another model needs a new measurement.
const TOKENS_PER_SECOND = 35.6;

const WINDOW_SECONDS = 300;
const MIN_WINDOW_SECONDS = 60;
const MAX_IN_FLIGHT = 8;
const REQUEST_TIMEOUT_MS = 60_000;
const OVERLOAD_WAITS_MS = [4_000, 8_000, 16_000];
const MIN_USEFUL_TIME_MS = 15_000;
const MAX_SILENT_GAP_SECONDS = 120;
const MAX_MISSING_RATIO = 0.1;
const MIN_SEGMENTS = 3;
export const HOLE_TEXT = '[trecho sem transcrição]';

const PROMPT =
  'Transcribe the speech of this video in the language the speaker uses. Never translate: if the speaker talks in Portuguese, write Portuguese. Start a new line at every sentence and begin each line with the time it starts in the video as [mm:ss] (minutes may exceed 59, e.g. [75:10]). Output only the transcript.';

const LANGUAGE_NAMES = { pt: 'Portuguese', en: 'English', es: 'Spanish' };
type Language = keyof typeof LANGUAGE_NAMES;

// \b treats accented letters as word boundaries, so "você" needs explicit letter lookarounds.
const stopwords = (words: string) =>
  new RegExp(`(?<!\\p{L})(?:${words})(?!\\p{L})`, 'giu');
const STOPWORDS: Record<Language, RegExp> = {
  pt: stopwords('que|não|você|uma|então|gente|aqui|são|isso'),
  en: stopwords('the|that|you|and|is|this|of|we'),
  es: stopwords('los|las|pero|usted|entonces|aquí|eso|muy'),
};

export interface TranscriptWindow {
  start: number;
  end: number | null;
}

export interface TimedSegment {
  time: string;
  seconds: number;
  text: string;
}

export type DurationEstimate =
  | { ok: true; seconds: number }
  // busy: Google was at its limit or did not answer, so asking later may work
  | { ok: false; reason: 'rejected' | 'unavailable' | 'busy' };

export interface GeminiTranscript {
  segments: TimedSegment[];
  missing: TranscriptWindow[];
}

/** Why the windows were not enough, when the answers themselves say it. */
export type TranscriptFault = 'busy' | 'no_speech';

export interface GeminiAttempt {
  /** The windows worth keeping, or null when there is nothing to keep. */
  windows: GeminiTranscript | null;
  fault: TranscriptFault | null;
  /** Seconds of video Google never heard: every request for them was refused or met an overload. */
  unansweredSeconds: number;
}

type Outcome =
  | { kind: 'good'; segments: TimedSegment[] }
  // overloaded: HTTP 5xx · dropped: no answer came back · unusable: an answer that is not the window's transcript
  // refused: rate limit, client error, or not sent at all
  | { kind: 'silent' | 'overloaded' | 'dropped' | 'unusable' | 'refused' };

interface RequestOptions {
  temperature?: number;
  hint?: string;
}

interface Piece {
  window: TranscriptWindow;
  segments: TimedSegment[] | null;
  /** How the last request for this piece ended. */
  kind: Outcome['kind'];
  /** Some request for this window, or for the one it was split from, was answered or lost: it may have been counted. */
  wasHeard: boolean;
}

interface GenerateContentResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const watchUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function callGemini(
  verb: 'countTokens' | 'generateContent',
  body: unknown,
  signal: AbortSignal
): Promise<Response> {
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  return fetch(`${API_BASE}/${model}:${verb}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': process.env.GEMINI_API_KEY,
    },
    body: JSON.stringify(body),
    signal,
  });
}

export function durationFromTokens(totalTokens: number): number {
  return Math.round(totalTokens / TOKENS_PER_SECOND);
}

export async function estimateDuration(id: string): Promise<DurationEstimate> {
  if (!process.env.GEMINI_API_KEY) return { ok: false, reason: 'unavailable' };

  try {
    const response = await callGemini(
      'countTokens',
      {
        contents: [
          {
            parts: [
              {
                fileData: { fileUri: watchUrl(id) },
                videoMetadata: { fps: FRAMES_PER_SECOND },
              },
            ],
          },
        ],
      },
      AbortSignal.timeout(10_000)
    );
    if ([400, 403, 404].includes(response.status)) {
      return { ok: false, reason: 'rejected' };
    }
    if (response.status === 429 || response.status >= 500) {
      return { ok: false, reason: 'busy' };
    }
    if (!response.ok) return { ok: false, reason: 'unavailable' };

    const { totalTokens } = (await response.json()) as { totalTokens?: number };
    return totalTokens
      ? { ok: true, seconds: durationFromTokens(totalTokens) }
      : { ok: false, reason: 'unavailable' };
  } catch {
    return { ok: false, reason: 'busy' };
  }
}

export async function youtubeOEmbed(
  id: string
): Promise<{
  status: number;
  title?: string;
  thumbnail?: string;
  channelName?: string;
  channelUrl?: string;
}> {
  try {
    const response = await fetch(
      `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watchUrl(id))}`,
      { signal: AbortSignal.timeout(5_000) }
    );
    if (!response.ok) return { status: response.status };
    const data = (await response.json()) as {
      title?: string;
      thumbnail_url?: string;
      author_name?: string;
      author_url?: string;
    };
    return {
      status: response.status,
      title: data.title,
      thumbnail: data.thumbnail_url,
      channelName: data.author_name,
      channelUrl: data.author_url,
    };
  } catch {
    return { status: 0 };
  }
}

export function planWindows(
  duration: number,
  size: number = WINDOW_SECONDS
): TranscriptWindow[] {
  const windows: TranscriptWindow[] = [];
  for (let start = 0; start < duration; start += size) {
    windows.push({ start, end: start + size });
  }
  if (
    windows.length > 1 &&
    duration - windows[windows.length - 1].start < MIN_WINDOW_SECONDS
  ) {
    windows.pop();
  }
  if (windows.length) windows[windows.length - 1].end = null;
  return windows;
}

export function parseTranscript(text: string): TimedSegment[] {
  const segments: TimedSegment[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const stamped = line.match(/^\[(\d{1,3}):(\d{2})\]\s*(.*)$/);
    if (stamped) {
      const seconds = Number(stamped[1]) * 60 + Number(stamped[2]);
      segments.push({ time: formatTime(seconds), seconds, text: stamped[3] });
    } else if (segments.length) {
      const open = segments[segments.length - 1];
      open.text = `${open.text} ${line}`.trim();
    }
  }
  return segments.filter((segment) => segment.text);
}

export function detectLanguage(text: string): Language | null {
  const ranked = (Object.keys(STOPWORDS) as Language[])
    .map((code) => ({
      code,
      hits: (text.match(STOPWORDS[code]) ?? []).length,
    }))
    .sort((a, b) => b.hits - a.hits);
  const [best, runnerUp] = ranked;
  return best.hits >= 10 && best.hits >= runnerUp.hits * 3 ? best.code : null;
}

function coversWindow(
  segments: TimedSegment[],
  window: TranscriptWindow,
  duration: number
): boolean {
  const end = window.end ?? duration;
  const inside = segments.filter(
    ({ seconds }) => seconds >= window.start - 10 && seconds <= end + 30
  ).length;
  if (inside < segments.length * 0.8) return false;

  // The first window may open with music, so its gap only counts from the first line on.
  let cursor = window.start === 0 ? segments[0].seconds : window.start;
  for (const { seconds } of segments) {
    if (seconds - cursor > MAX_SILENT_GAP_SECONDS) return false;
    cursor = Math.max(cursor, seconds);
  }
  return end - cursor <= MAX_SILENT_GAP_SECONDS;
}

function createLimiter(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active++;
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

function halves(window: TranscriptWindow, duration: number) {
  const end = window.end ?? duration;
  const middle = window.start + Math.round((end - window.start) / 2);
  return [
    { start: window.start, end: middle },
    { start: middle, end: window.end },
  ];
}

const joinText = (segments: TimedSegment[]) =>
  segments.map((segment) => segment.text).join('\n');

/**
 * Busy when a window met a limit, an overload or no answer: later it may work. No speech only when every window was
 * answered and almost nothing was said. A blocked or half-covered window says neither.
 */
export function faultOf(
  kinds: Array<Outcome['kind']>,
  keptLines: number
): TranscriptFault | null {
  if (
    kinds.some((kind) => ['refused', 'overloaded', 'dropped'].includes(kind))
  ) {
    return 'busy';
  }
  const heardAll =
    kinds.length > 0 &&
    kinds.every((kind) => kind === 'good' || kind === 'silent');
  return heardAll && keptLines < MIN_SEGMENTS ? 'no_speech' : null;
}

/**
 * Transcribes a public YouTube video in parallel windows. What may have been billed is asked for again at most once.
 * Returns the good windows and the ones still missing, or no windows when there is nothing to keep.
 */
export async function geminiTranscript(
  ctx: VideoPipelineContext,
  id: string,
  duration: number,
  deadline: number
): Promise<GeminiAttempt> {
  if (!process.env.GEMINI_API_KEY) {
    return { windows: null, fault: null, unansweredSeconds: duration };
  }

  const windows = planWindows(duration);
  const limit = createLimiter(MAX_IN_FLIGHT);
  const stop = new AbortController();
  let rateLimited = false;
  const halted = () => rateLimited || stop.signal.aborted;

  const request = (
    window: TranscriptWindow,
    attempt: number,
    { temperature = 0, hint = '' }: RequestOptions = {}
  ): Promise<Outcome> =>
    limit(async () => {
      const timeLeft = deadline - Date.now();
      if (halted() || timeLeft <= 0) return { kind: 'refused' };

      const startedAt = Date.now();
      let httpStatus: number | undefined;
      let errorMessage: string | undefined;
      let body: GenerateContentResponse = {};
      let outcome: Outcome;
      let segments: TimedSegment[] = [];

      try {
        const response = await callGemini(
          'generateContent',
          {
            contents: [
              {
                parts: [
                  {
                    fileData: { fileUri: watchUrl(id) },
                    videoMetadata: {
                      fps: FRAMES_PER_SECOND,
                      startOffset: `${window.start}s`,
                      ...(window.end !== null && {
                        endOffset: `${window.end}s`,
                      }),
                    },
                  },
                  { text: hint ? `${PROMPT} ${hint}` : PROMPT },
                ],
              },
            ],
            generationConfig: {
              temperature,
              mediaResolution: 'MEDIA_RESOLUTION_LOW',
              maxOutputTokens: 16000,
            },
          },
          AbortSignal.any([
            stop.signal,
            AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, timeLeft)),
          ])
        );
        httpStatus = response.status;

        if (response.ok) {
          body = (await response.json()) as GenerateContentResponse;
          const candidate = body.candidates?.[0];
          const text = (candidate?.content?.parts ?? [])
            .map((part) => part.text ?? '')
            .join('');
          segments = parseTranscript(text);
          if (candidate?.finishReason !== 'STOP') outcome = { kind: 'unusable' };
          else if (!text.trim()) outcome = { kind: 'silent' };
          else if (
            segments.length &&
            coversWindow(segments, window, duration)
          ) {
            outcome = { kind: 'good', segments };
          } else outcome = { kind: 'unusable' };
        } else if (httpStatus >= 500) {
          outcome = { kind: 'overloaded' };
        } else {
          // After a rate limit the requests in flight still finish: their windows are paid for and worth keeping.
          if (httpStatus === 429) rateLimited = true;
          else stop.abort();
          outcome = { kind: 'refused' };
        }
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : 'Request failed';
        outcome = { kind: 'dropped' };
      }

      const good = outcome.kind === 'good';
      const usage = body.usageMetadata;
      await logVideoEvent({
        ctx,
        stage: 'transcribe',
        event: good ? 'completed' : 'failed',
        msg: good ? 'gemini_window_ok' : 'gemini_window_failed',
        provider: 'gemini',
        attempt,
        durationMs: Date.now() - startedAt,
        httpStatus,
        outputSummary: {
          start: window.start,
          end: window.end,
          promptTokens: usage?.promptTokenCount ?? 0,
          outputTokens:
            (usage?.candidatesTokenCount ?? 0) +
            (usage?.thoughtsTokenCount ?? 0),
          segments: segments.length,
          finishReason: body.candidates?.[0]?.finishReason,
          language: detectLanguage(joinText(segments)),
        },
        errorCode: good
          ? undefined
          : httpStatus === 429
            ? 'PROVIDER_RATE_LIMITED'
            : 'GEMINI_FAILED',
        errorMessage,
      });
      return outcome;
    });

  /** Repeats what Google refused for being overloaded, which reports no tokens. The wait holds no request slot. */
  const ask = async (
    window: TranscriptWindow,
    firstAttempt = 1,
    options: RequestOptions = {}
  ): Promise<Outcome> => {
    for (let tries = 0; ; tries++) {
      const outcome = await request(window, firstAttempt + tries, options);
      if (outcome.kind !== 'overloaded') return outcome;

      const wait = OVERLOAD_WAITS_MS[tries];
      const worthIt = deadline - Date.now() > wait + MIN_USEFUL_TIME_MS;
      if (wait === undefined || !worthIt || halted()) return outcome;
      await sleep(wait);
    }
  };

  const reachedGoogle = (outcome: Outcome) =>
    outcome.kind !== 'refused' && outcome.kind !== 'overloaded';

  const toPiece = (
    window: TranscriptWindow,
    outcome: Outcome,
    wasHeardBefore = false
  ): Piece => ({
    window,
    segments: outcome.kind === 'good' ? outcome.segments : null,
    kind: outcome.kind,
    wasHeard: wasHeardBefore || reachedGoogle(outcome),
  });

  const transcribeWindow = async (
    window: TranscriptWindow
  ): Promise<Piece[]> => {
    const first = await ask(window);
    if (first.kind === 'dropped' && !halted()) {
      // A lost answer may have been billed, so the window gets this one repeat and nothing after it.
      await sleep(OVERLOAD_WAITS_MS[0]);
      return [toPiece(window, await ask(window, 2), true)];
    }
    if (first.kind === 'unusable' && !halted()) {
      // Google blocks output that looks like published text (RECITATION), which happens when a lecture reads the law
      // aloud. Shorter pieces at a higher temperature get through.
      return Promise.all(
        halves(window, duration).map(async (half) =>
          toPiece(half, await ask(half, 2, { temperature: 1 }), true)
        )
      );
    }
    if (first.kind === 'silent' && windows.length === 1 && !halted()) {
      // One empty answer would decide that the whole video has no speech, so it is asked for once more.
      return [toPiece(window, await ask(window, 2), true)];
    }
    return [toPiece(window, first)];
  };

  const pieces = (await Promise.all(windows.map(transcribeWindow))).flat();
  const unansweredSeconds = pieces
    .filter((piece) => !piece.wasHeard)
    .reduce(
      (sum, { window }) => sum + (window.end ?? duration) - window.start,
      0
    );
  if (stop.signal.aborted) {
    return { windows: null, fault: null, unansweredSeconds };
  }

  await fixTranslatedPieces(pieces, request);

  const seen = new Set<string>();
  const segments = pieces
    .flatMap((piece) => piece.segments ?? [])
    .sort((a, b) => a.seconds - b.seconds)
    .filter(({ seconds, text }) => {
      const key = `${seconds} ${text}`;
      return !seen.has(key) && seen.add(key);
    });
  const fault = faultOf(
    pieces.map((piece) => piece.kind),
    segments.length
  );
  if (!segments.length) return { windows: null, fault, unansweredSeconds };

  return {
    windows: {
      segments,
      missing: pieces
        .filter((piece) => !piece.segments)
        .map((piece) => piece.window),
    },
    fault,
    unansweredSeconds,
  };
}

/**
 * Builds the transcript out of the Gemini windows, taking the missing ones from the video's own captions. Returns null
 * when the result would still not be a complete transcript, so the caller can use the captions alone or fail.
 */
export function assembleTranscript(
  gemini: GeminiTranscript,
  captions: TranscriptSegment[] | null | undefined,
  duration: number
): TranscriptResult | null {
  const endOf = (window: TranscriptWindow) => window.end ?? duration + 30;
  const isIn = (window: TranscriptWindow) => (segment: TimedSegment) =>
    segment.seconds >= window.start && segment.seconds < endOf(window);

  let lines = (captions ?? []).map(({ time, text }) => {
    const [minutes, seconds] = time.split(':').map(Number);
    return { time, seconds: minutes * 60 + seconds, text };
  });
  const spoken = detectLanguage(joinText(gemini.segments));
  const captioned = detectLanguage(joinText(lines));
  if (spoken && captioned && spoken !== captioned) lines = [];

  const filled = gemini.missing.filter((window) => lines.some(isIn(window)));
  const holes = gemini.missing.filter((window) => !filled.includes(window));
  const missingSeconds = holes.reduce(
    (sum, window) => sum + (window.end ?? duration) - window.start,
    0
  );
  if (missingSeconds > duration * MAX_MISSING_RATIO) return null;

  const inFilled = (segment: TimedSegment) =>
    filled.some((window) => isIn(window)(segment));
  const segments = [
    // A window may run a few lines past its end, into speech the captions now cover.
    ...gemini.segments.filter((segment) => !inFilled(segment)),
    ...lines.filter(inFilled),
  ].sort((a, b) => a.seconds - b.seconds);
  if (segments.length < MIN_SEGMENTS) return null;

  const markers = holes.map(({ start }) => ({
    time: formatTime(start),
    seconds: start,
    text: HOLE_TEXT,
  }));

  return {
    text: joinText(segments),
    segments: [...segments, ...markers]
      .sort((a, b) => a.seconds - b.seconds)
      .map(({ time, text }) => ({ time, text })),
    provider: 'gemini',
    duration,
  };
}

/** The model sometimes answers one window in English. Ask again once, naming the language of the other windows. */
async function fixTranslatedPieces(
  pieces: Piece[],
  request: (
    window: TranscriptWindow,
    attempt: number,
    options: RequestOptions
  ) => Promise<Outcome>
): Promise<void> {
  const languages = pieces.map((piece) =>
    piece.segments ? detectLanguage(joinText(piece.segments)) : null
  );
  const known = languages.filter((language) => language !== null);
  const main = (Object.keys(LANGUAGE_NAMES) as Language[]).find(
    (code) => known.filter((language) => language === code).length * 2 > known.length
  );
  if (!main) return;

  await Promise.all(
    pieces.map(async (piece, index) => {
      if (languages[index] === null || languages[index] === main) return;
      const outcome = await request(piece.window, 2, {
        hint: `The speaker talks in ${LANGUAGE_NAMES[main]}.`,
      });
      if (outcome.kind === 'good') piece.segments = outcome.segments;
    })
  );
}
