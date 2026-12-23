import { OpenAI } from 'openai';
import type { ZodType } from 'zod';
import { paidFallbackEnabled } from '../../config/pipeline-limits';
import { logVideoEvent } from '../../lib/log-video-event';
import type { VideoPipelineContext } from '../../lib/video-types';

const CALL_TIMEOUT_MS = 30_000;

interface Try {
  provider: 'gemini' | 'openai';
  model: string;
  waitMs?: number;
}

/**
 * Google's overloads (503) come in short bursts, one model at a time: a sibling model answers while the first one
 * recovers, and the first is asked again before leaving Google.
 */
const plan = (): Try[] => {
  const model = process.env.ANALYSIS_MODEL || 'gemini-3.5-flash-lite';
  return [
    { provider: 'gemini', model },
    { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    { provider: 'gemini', model, waitMs: 2000 },
    // The only try that costs money: the owner can switch it off without a deploy.
    ...(paidFallbackEnabled()
      ? [{ provider: 'openai' as const, model: 'gpt-4o-mini' }]
      : []),
  ];
};

export interface Question<T> {
  /** What is being asked, for the logs. */
  name: string;
  prompt: string;
  schema: ZodType<T>;
  jsonSchema: Record<string, unknown>;
  maxOutputTokens: number;
}

export interface Answer<T> {
  value: T;
  model: string;
  tokensUsed: number;
}

interface RawAnswer {
  text: string;
  complete: boolean;
  tokensIn: number;
  tokensOut: number;
}

class ModelError extends Error {
  constructor(
    message: string,
    /** Worth asking the same model again. */
    readonly again: boolean
  ) {
    super(message);
  }
}

/**
 * One JSON answer, checked against its schema, from the first model able to give it. Throws when nobody could in time.
 * `onTokens` hears about every try, also the ones whose answer was useless: they are billed all the same.
 */
export async function askModel<T>(
  question: Question<T>,
  {
    ctx,
    deadline,
    onTokens,
  }: {
    ctx?: VideoPipelineContext;
    deadline: number;
    onTokens?: (tokens: number) => void;
  }
): Promise<Answer<T>> {
  const refused = new Set<string>();
  let lastError: unknown = new Error('Analysis deadline exceeded');

  for (const [index, { provider, model, waitMs = 0 }] of plan().entries()) {
    if (refused.has(model)) continue;
    if (waitMs) await pause(waitMs);
    const timeLeft = deadline - Date.now();
    if (timeLeft <= 0) break;

    const startedAt = Date.now();
    let raw: RawAnswer | undefined;
    try {
      const signal = AbortSignal.timeout(Math.min(CALL_TIMEOUT_MS, timeLeft));
      raw = await (provider === 'gemini'
        ? askGemini(model, question, signal)
        : askOpenAI(model, question, signal));
      onTokens?.(raw.tokensIn + raw.tokensOut);
      const value = parse(question, raw);
      await report('completed');
      return { value, model, tokensUsed: raw.tokensIn + raw.tokensOut };
    } catch (error) {
      lastError = error;
      if (error instanceof ModelError && !error.again) refused.add(model);
      await report('failed', error);
    }

    async function report(event: 'completed' | 'failed', error?: unknown) {
      await logVideoEvent({
        ctx,
        stage: 'ai',
        event,
        msg: 'analysis_call',
        provider,
        attempt: index + 1,
        ...(event === 'failed' && {
          errorMessage: describe(error),
        }),
        outputSummary: {
          question: question.name,
          model,
          ms: Date.now() - startedAt,
          tokensIn: raw?.tokensIn,
          tokensOut: raw?.tokensOut,
        },
      });
    }
  }
  throw lastError;
}

function parse<T>(question: Question<T>, raw: RawAnswer): T {
  if (!raw.complete) throw new ModelError('Answer was cut short', true);
  let json: unknown;
  try {
    json = JSON.parse(raw.text);
  } catch {
    throw new ModelError('Answer is not JSON', true);
  }
  const result = question.schema.safeParse(json);
  if (result.success === false) {
    throw new ModelError('Answer does not match the schema', true);
  }
  return result.data;
}

async function askGemini(
  model: string,
  question: Question<unknown>,
  signal: AbortSignal
): Promise<RawAnswer> {
  if (!process.env.GEMINI_API_KEY) {
    throw new ModelError('GEMINI_API_KEY is not set', false);
  }
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': process.env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: question.prompt }] }],
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: question.maxOutputTokens,
          responseMimeType: 'application/json',
          responseJsonSchema: question.jsonSchema,
          thinkingConfig: { thinkingLevel: 'minimal' },
        },
      }),
      signal,
    }
  );
  if (!response.ok) {
    await response.body?.cancel();
    // A spent quota (429) or a refused request (4xx) stays that way for this model; an overload (5xx) passes.
    throw new ModelError(
      `Gemini answered ${response.status}`,
      response.status >= 500
    );
  }
  const body = await response.json();
  const candidate = body.candidates?.[0];
  return {
    text: (candidate?.content?.parts ?? [])
      .map((part: { text?: string }) => part.text ?? '')
      .join(''),
    complete: candidate?.finishReason === 'STOP',
    tokensIn: body.usageMetadata?.promptTokenCount ?? 0,
    tokensOut:
      (body.usageMetadata?.candidatesTokenCount ?? 0) +
      (body.usageMetadata?.thoughtsTokenCount ?? 0),
  };
}

let openai: OpenAI | undefined;

async function askOpenAI(
  model: string,
  question: Question<unknown>,
  signal: AbortSignal
): Promise<RawAnswer> {
  if (!process.env.OPENAI_API_KEY) {
    throw new ModelError('OPENAI_API_KEY is not set', false);
  }
  openai ??= new OpenAI({ apiKey: process.env.OPENAI_API_KEY, maxRetries: 0 });
  const completion = await openai.chat.completions.create(
    {
      model,
      messages: [{ role: 'user', content: question.prompt }],
      temperature: 0.3,
      max_tokens: question.maxOutputTokens,
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: question.name,
          strict: true,
          schema: question.jsonSchema,
        },
      },
    },
    { signal }
  );
  const choice = completion.choices[0];
  return {
    text: choice?.message?.content ?? '',
    complete: choice?.finish_reason === 'stop',
    tokensIn: completion.usage?.prompt_tokens ?? 0,
    tokensOut: completion.usage?.completion_tokens ?? 0,
  };
}

/** Never a provider's own text: it may name our account, and the person can read these events. */
function describe(error: unknown): string {
  if (error instanceof ModelError) return error.message;
  const { name, status } = (error ?? {}) as { name?: string; status?: number };
  return [name ?? 'Error', status].filter(Boolean).join(' ');
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
