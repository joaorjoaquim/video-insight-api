import type { VideoPipelineContext } from '../../lib/video-types';
import { askModel } from './ask-model';
import { createQuoteFinder, type LineRange } from './locate-quote';
import {
  outlineJsonSchema,
  outlinePrompt,
  outlineSchema,
  pointsJsonSchema,
  pointsPrompt,
  pointsSchema,
  type AnalysisLanguage,
  type Outline,
  type Point,
} from './prompts';

export interface TranscriptLine {
  /** "mm:ss", or "" when the provider gave no times. */
  time: string;
  text: string;
}

interface AnalysisItem {
  label: string;
  text: string;
  evidence: string;
  startSeconds?: number;
}

export interface AnalysisDashboard {
  summary: {
    thesis: string;
    text: string;
    topics: string[];
    metrics: [];
  };
  insights: {
    chips: [];
    sections: Array<{
      title: string;
      icon: '';
      startSeconds?: number;
      items: AnalysisItem[];
    }>;
  };
  mindMap: {
    root: string;
    branches: Array<{
      label: string;
      startSeconds?: number;
      children: Array<{ label: string; startSeconds?: number }>;
    }>;
  };
}

export interface Analysis {
  dashboard: AnalysisDashboard;
  tokensUsed: number;
  model: string;
  /** False when a part came back without its points, or when most points could not be proven. */
  complete: boolean;
}

type Part = LineRange & { title: string };

/** Minutes may go past 59: the transcript writes 73:05 for an hour, thirteen minutes and five seconds. */
export function toSeconds(time: string): number | undefined {
  const match = /^(\d+):(\d{2})$/.exec(time);
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
}

/**
 * A transcript turned into something to study: an outline of the whole, then the points of each part in parallel, so
 * that a long video takes about as long as a short one. A point stays only if its quote is in the transcript.
 */
export async function analyzeTranscript(input: {
  segments: TranscriptLine[];
  title?: string | null;
  language: AnalysisLanguage;
  duration?: number | null;
  ctx?: VideoPipelineContext;
  deadline: number;
}): Promise<Analysis> {
  const { segments, title, language, duration, ctx, deadline } = input;
  if (!segments.length) throw new Error('Nothing to analyze');

  let tokensUsed = 0;
  const options = {
    ctx,
    deadline,
    onTokens: (tokens: number) => {
      tokensUsed += tokens;
    },
  };
  const numbered = ({ from, to }: LineRange) =>
    segments
      .slice(from, to + 1)
      .map((line, i) => `${from + i}|${line.text}`)
      .join('\n');
  const whole = { from: 0, to: segments.length - 1 };
  const seconds =
    toSeconds(segments[whole.to].time) ??
    (duration || secondsOfSpeech(segments));

  const outline = await askModel(
    {
      name: 'outline',
      prompt: outlinePrompt({
        transcript: numbered(whole),
        title,
        language,
        seconds,
        partsWanted: partsFor(seconds),
      }),
      schema: outlineSchema,
      jsonSchema: outlineJsonSchema,
      maxOutputTokens: 2500,
    },
    options
  );

  const parts = toParts(outline.value.parts, segments.length);
  const answers = await Promise.allSettled(
    parts.map((part) =>
      askModel(
        {
          name: 'points',
          prompt: pointsPrompt({
            transcript: numbered(part),
            title,
            part: part.title,
            otherParts: parts
              .filter((other) => other !== part)
              .map((other) => other.title),
            names: outline.value.names.slice(0, 8),
            language,
          }),
          schema: pointsSchema,
          jsonSchema: pointsJsonSchema,
          maxOutputTokens: 1500,
        },
        options
      )
    )
  );
  const failures = answers.filter(
    (answer): answer is PromiseRejectedResult => answer.status === 'rejected'
  );
  if (failures.length > parts.length / 2) throw failures[0].reason;

  const findQuote = createQuoteFinder(segments.map((line) => line.text));
  const keepProven = (points: Point[], part: Part): AnalysisItem[] =>
    points.flatMap(({ label, text, quote }) => {
      const found = findQuote(quote, part);
      if (!found) return [];
      return [
        {
          label: label.trim(),
          text: text.trim(),
          evidence: found.text,
          ...startOf(segments[found.line]),
        },
      ];
    });

  const sections = parts.map((part, i) => {
    const answer = answers[i];
    return {
      title: part.title,
      icon: '' as const,
      ...startOf(segments[part.from]),
      items:
        answer.status === 'fulfilled'
          ? keepProven(answer.value.value.points, part)
          : [],
    };
  });

  const offered = answers.reduce(
    (sum, answer) =>
      sum + (answer.status === 'fulfilled' ? answer.value.value.points.length : 0),
    0
  );
  const proven = sections.reduce((sum, part) => sum + part.items.length, 0);

  const thesis = outline.value.thesis.trim();
  return {
    tokensUsed,
    model: outline.model,
    complete: !failures.length && proven * 2 >= offered,
    dashboard: {
      summary: {
        thesis,
        text: outline.value.summary.map((text) => text.trim()).join('\n\n'),
        topics: outline.value.topics.map((topic) => topic.trim()).filter(Boolean).slice(0, 8),
        metrics: [],
      },
      insights: { chips: [], sections },
      mindMap: {
        root: thesis,
        branches: sections.map(({ title: label, startSeconds, items }) => ({
          label,
          ...(startSeconds !== undefined && { startSeconds }),
          children: items.map((item) => ({
            label: item.label,
            ...(item.startSeconds !== undefined && {
              startSeconds: item.startSeconds,
            }),
          })),
        })),
      },
    },
  };
}

const MAX_PARTS = 9;

const partsFor = (seconds: number) =>
  Math.min(MAX_PARTS, Math.max(1, Math.round(1.15 * Math.sqrt(seconds / 60))));

const SPOKEN_WORDS_PER_MINUTE = 140;

const secondsOfSpeech = (segments: TranscriptLine[]) =>
  (segments.reduce((sum, line) => sum + line.text.split(/\s+/).length, 0) /
    SPOKEN_WORDS_PER_MINUTE) *
  60;

function startOf(line: TranscriptLine): { startSeconds?: number } {
  const startSeconds = toSeconds(line.time);
  return startSeconds === undefined ? {} : { startSeconds };
}

/** Parts cover the whole transcript, in order. One that starts out of range or out of order is dropped. */
export function toParts(parts: Outline['parts'], lineCount: number): Part[] {
  const starts: Array<{ title: string; from: number }> = [];
  for (const { title, firstLine } of parts) {
    const from = starts.length ? firstLine : 0;
    const previous = starts[starts.length - 1];
    if (from >= lineCount || (previous && from <= previous.from)) continue;
    starts.push({ title: title.trim(), from });
    if (starts.length === MAX_PARTS) break;
  }
  return starts.map((part, i) => ({
    ...part,
    to: (starts[i + 1]?.from ?? lineCount) - 1,
  }));
}
