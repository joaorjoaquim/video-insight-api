import './helpers/safe-env';

jest.mock('../src/lib/log-video-event', () => ({
  logVideoEvent: jest.fn(async () => {}),
}));
jest.mock('../src/config/db.config', () => ({
  connectionSource: { transaction: jest.fn(), getRepository: jest.fn() },
}));

import { logVideoEvent } from '../src/lib/log-video-event';
import { connectionSource } from '../src/config/db.config';
import {
  detectLanguage,
  durationFromTokens,
  estimateDuration,
  extractYouTubeId,
  geminiTranscript,
  parseTranscript,
  planWindows,
  pollSupadataJob,
  reserveDailyMinutes,
  supadataCaptions,
  vdcCheckTranscriptionStatusOnce,
  vdcDownloadVideo,
  vdcRequestTranscription,
} from '../src/services/transcript-providers';

const ID = 'dQw4w9WgXcQ';
const ctx = {
  correlationId: 'vid_test',
  videoId: 1,
  userId: 1,
  videoUrl: `https://www.youtube.com/watch?v=${ID}`,
};

const fetchMock = jest.fn();
const realFetch = global.fetch;
const realSetTimeout = global.setTimeout;

const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status });

const stamp = (seconds: number) =>
  `[${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}]`;

const PT = 'então você não sabe que isso é uma coisa';
const EN = 'and this is the thing that you know of';

/** One line every 30 s from `start` up to `end`. */
function speech(start: number, end: number, line = PT): string {
  const lines: string[] = [];
  for (let s = start; s < end; s += 30) lines.push(`${stamp(s)} ${line} ${s}`);
  return lines.join('\n');
}

const answer = (text: string, finishReason = 'STOP') =>
  json(200, {
    candidates: [{ content: { parts: [{ text }] }, finishReason }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  });

interface SentRequest {
  start: number;
  end: number | null;
  temperature: number;
  prompt: string;
}

function readRequest(init: RequestInit): SentRequest {
  const body = JSON.parse(init.body as string);
  const [video, prompt] = body.contents[0].parts;
  const { startOffset, endOffset } = video.videoMetadata;
  return {
    start: parseInt(startOffset, 10),
    end: endOffset ? parseInt(endOffset, 10) : null,
    temperature: body.generationConfig.temperature,
    prompt: prompt.text,
  };
}

/** Answers each Gemini request by the window it asks for and records what was sent. */
function gemini(
  duration: number,
  reply: (request: SentRequest, nth: number) => Response | undefined
): SentRequest[] {
  const sent: SentRequest[] = [];
  fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
    const request = readRequest(init);
    const nth = sent.filter((other) => other.start === request.start).length;
    sent.push(request);
    return (
      reply(request, nth) ??
      answer(speech(request.start, request.end ?? duration))
    );
  });
  return sent;
}

const transcribe = (duration: number) =>
  geminiTranscript(ctx, ID, duration, Date.now() + 150_000);

beforeEach(() => {
  jest.clearAllMocks();
  fetchMock.mockReset();
  global.fetch = fetchMock as typeof fetch;
  // The pause before a second attempt is real time in production and noise here.
  jest
    .spyOn(global, 'setTimeout')
    .mockImplementation(((fn: () => void) => realSetTimeout(fn, 0)) as never);
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.SUPADATA_API_KEY = 'test-key';
  delete process.env.VDC_ENABLED;
  delete process.env.GEMINI_DAILY_MINUTES_CAP;
});

afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = realFetch;
});

describe('extractYouTubeId', () => {
  it.each([
    `https://www.youtube.com/watch?v=${ID}&t=10s`,
    `https://youtube.com/watch?v=${ID}`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://music.youtube.com/watch?v=${ID}`,
    `https://youtu.be/${ID}?si=abc`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/live/${ID}`,
    `https://www.youtube.com/embed/${ID}`,
  ])('reads %s', (url) => {
    expect(extractYouTubeId(url)).toBe(ID);
  });

  it.each([
    `https://evil.com/?u=youtube.com/watch?v=${ID}`,
    `https://youtube.com.evil.com/watch?v=${ID}`,
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/@channel',
    'https://vimeo.com/123456789',
    'not a url',
  ])('refuses %s', (url) => {
    expect(extractYouTubeId(url)).toBeNull();
  });
});

describe('windows and parsing', () => {
  it('turns tokens into the measured duration', () => {
    expect(durationFromTokens(50405)).toBe(1416);
  });

  it.each([
    [200, 1],
    [630, 2],
    [1875, 7],
    [5400, 18],
  ])('splits %i s into %i windows with an open end', (duration, count) => {
    const windows = planWindows(duration);
    expect(windows).toHaveLength(count);
    expect(windows[0].start).toBe(0);
    expect(windows[count - 1].end).toBeNull();
    windows.slice(1).forEach((window, i) => {
      expect(window.start).toBe(windows[i].end);
    });
  });

  it('reads real output and keeps a line without a time', () => {
    const segments = parseTranscript(
      [
        'Here is the transcript:',
        '[00:06] Olá pessoal, tudo bem?',
        '[00:08] Vamos começar agora um curso completo de cálculo,',
        'aqui no canal.',
        '',
        '[75:10] Função do primeiro grau, função do segundo grau.',
        '[75:12]',
      ].join('\n')
    );
    expect(segments).toEqual([
      { time: '00:06', seconds: 6, text: 'Olá pessoal, tudo bem?' },
      {
        time: '00:08',
        seconds: 8,
        text: 'Vamos começar agora um curso completo de cálculo, aqui no canal.',
      },
      {
        time: '75:10',
        seconds: 4510,
        text: 'Função do primeiro grau, função do segundo grau.',
      },
    ]);
  });

  it('counts accented stopwords and stays silent when unsure', () => {
    expect(detectLanguage('você '.repeat(10))).toBe('pt');
    expect(detectLanguage(EN.repeat(3))).toBe('en');
    expect(detectLanguage('Inciso 1. Homens e mulheres são iguais.')).toBeNull();
  });
});

describe('geminiTranscript', () => {
  it('asks once per window and joins the answers in order', async () => {
    const sent = gemini(900, () => undefined);
    const result = await transcribe(900);

    expect(sent.map(({ start, end }) => [start, end])).toEqual([
      [0, 300],
      [300, 600],
      [600, null],
    ]);
    expect(sent.every((request) => request.temperature === 0)).toBe(true);
    expect(result.provider).toBe('gemini');
    expect(result.segments).toHaveLength(30);
    expect(result.segments.map((s) => s.time)).toEqual(
      [...result.segments.map((s) => s.time)].sort()
    );
  });

  it('repeats a window once when Google is overloaded', async () => {
    const sent = gemini(900, ({ start }, nth) =>
      start === 300 && nth === 0 ? json(503) : undefined
    );
    const result = await transcribe(900);
    expect(sent).toHaveLength(4);
    expect(result.segments).toHaveLength(30);
  });

  it('splits a blocked window in two halves at temperature 1', async () => {
    const sent = gemini(900, ({ start, end }) =>
      start === 300 && end === 600 ? answer('', 'RECITATION') : undefined
    );
    const result = await transcribe(900);
    expect(sent.slice(3)).toEqual([
      expect.objectContaining({ start: 300, end: 450, temperature: 1 }),
      expect.objectContaining({ start: 450, end: 600, temperature: 1 }),
    ]);
    expect(result.segments).toHaveLength(30);
  });

  it.each([
    ['cut by the token limit', () => answer(speech(300, 600), 'MAX_TOKENS')],
    ['timed from the window start', () => answer(speech(0, 300))],
    ['stopping 130 s early', () => answer(speech(300, 480))],
    ['starting 130 s late', () => answer(speech(440, 600))],
    ['without any time', () => answer('texto corrido sem tempo')],
  ])('does not accept a window %s', async (_name, reply) => {
    const sent = gemini(900, ({ start, end }) =>
      start === 300 && end === 600 ? reply() : undefined
    );
    const result = await transcribe(900);
    expect(sent).toHaveLength(5);
    expect(result.segments).toHaveLength(30);
  });

  it('shows a hole in a long video when a window fails twice', async () => {
    const sent = gemini(5400, ({ start }) =>
      start === 1200 ? json(503) : undefined
    );
    const result = await transcribe(5400);
    expect(sent.filter((request) => request.start === 1200)).toHaveLength(2);
    const holes = result.segments.filter((s) => s.text.includes('trecho sem'));
    expect(holes).toEqual([
      { time: '20:00', text: '[trecho sem transcrição]' },
    ]);
    expect(result.text).not.toContain('trecho sem');
  });

  it('gives up on a short video when a window fails twice', async () => {
    gemini(600, ({ start }) => (start === 300 ? json(503) : undefined));
    expect(await transcribe(600)).toBeNull();
  });

  it('counts a silent window as missing without asking again', async () => {
    const sent = gemini(600, ({ start }) =>
      start === 300 ? answer('') : undefined
    );
    expect(await transcribe(600)).toBeNull();
    expect(sent).toHaveLength(2);
  });

  it('stops at the first rate limit', async () => {
    // One window of 18 is under the 10% of holes, so only the rate limit itself can discard the rest.
    const sent = gemini(5400, ({ start }) =>
      start === 300 ? json(429) : undefined
    );
    expect(await transcribe(5400)).toBeNull();
    expect(sent.filter((request) => request.start === 300)).toHaveLength(1);
    expect(logVideoEvent).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 'PROVIDER_RATE_LIMITED' })
    );
  });

  it('asks again, naming the language, for a window that came translated', async () => {
    const sent = gemini(900, ({ start, end }, nth) =>
      start === 300 && nth === 0 ? answer(speech(start, end, EN)) : undefined
    );
    const result = await transcribe(900);
    expect(sent).toHaveLength(4);
    expect(sent[3].prompt).toContain('The speaker talks in Portuguese.');
    expect(result.text).not.toContain(EN);
  });

  it('keeps the translated window when the second answer fails', async () => {
    gemini(900, ({ start, end }, nth) => {
      if (start !== 300) return undefined;
      return nth === 0 ? answer(speech(start, end, EN)) : json(429);
    });
    const result = await transcribe(900);
    expect(result.segments).toHaveLength(30);
    expect(result.text).toContain(EN);
  });

  it('never runs more than 8 requests at once', async () => {
    let active = 0;
    let peak = 0;
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => realSetTimeout(resolve, 5));
      active--;
      const { start, end } = readRequest(init);
      return answer(speech(start, end ?? 5400));
    });
    await transcribe(5400);
    expect(fetchMock).toHaveBeenCalledTimes(18);
    expect(peak).toBe(8);
  });

  it('makes no request past the deadline or without a key', async () => {
    gemini(900, () => undefined);
    expect(await geminiTranscript(ctx, ID, 900, Date.now() - 1)).toBeNull();
    delete process.env.GEMINI_API_KEY;
    expect(await transcribe(900)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('estimateDuration', () => {
  it.each([
    [400, 'rejected'],
    [403, 'rejected'],
    [404, 'rejected'],
    [429, 'unavailable'],
    [503, 'unavailable'],
  ])('reads HTTP %i as %s', async (status, reason) => {
    fetchMock.mockResolvedValue(json(status));
    expect(await estimateDuration(ID)).toEqual({ ok: false, reason });
  });

  it('returns seconds', async () => {
    fetchMock.mockResolvedValue(json(200, { totalTokens: 50405 }));
    expect(await estimateDuration(ID)).toEqual({ ok: true, seconds: 1416 });
  });
});

describe('reserveDailyMinutes', () => {
  function database(used: number) {
    const manager = {
      query: jest.fn(async (sql: string) =>
        sql.includes('SUM') ? [{ used }] : []
      ),
      insert: jest.fn(),
    };
    (connectionSource.transaction as jest.Mock).mockImplementation(
      (run: (m: typeof manager) => unknown) => run(manager)
    );
    return manager;
  }

  it('locks, then stores the seconds while they fit', async () => {
    process.env.GEMINI_DAILY_MINUTES_CAP = '10';
    const manager = database(300);
    expect(await reserveDailyMinutes(ctx, 300)).toBe(true);
    expect(manager.query.mock.calls[0][0]).toContain('pg_advisory_xact_lock');
    expect(manager.insert).toHaveBeenCalledTimes(1);
  });

  it('refuses what does not fit, and everything when the cap is 0', async () => {
    process.env.GEMINI_DAILY_MINUTES_CAP = '10';
    const manager = database(301);
    expect(await reserveDailyMinutes(ctx, 300)).toBe(false);
    process.env.GEMINI_DAILY_MINUTES_CAP = '0';
    database(0);
    expect(await reserveDailyMinutes(ctx, 1)).toBe(false);
    expect(manager.insert).not.toHaveBeenCalled();
  });
});

describe('Supadata', () => {
  it('asks once for existing captions with their times', async () => {
    fetchMock.mockResolvedValue(
      json(200, { content: [{ text: ' Olá ', offset: 61000 }] })
    );
    const result = await supadataCaptions(ctx);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('text=false&mode=native');
    expect(result).toMatchObject({ segments: [{ time: '01:01', text: 'Olá' }] });
  });

  it('never asks for a failed job again', async () => {
    fetchMock.mockResolvedValue(json(200, { status: 'failed' }));
    expect(await pollSupadataJob(ctx, 'job-1')).toBe('failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps a job pending when the answer is not about the job', async () => {
    fetchMock.mockResolvedValueOnce(json(429));
    expect(await pollSupadataJob(ctx, 'job-1')).toBe('pending');
    fetchMock.mockRejectedValueOnce(new Error('network'));
    expect(await pollSupadataJob(ctx, 'job-1')).toBe('pending');
    delete process.env.SUPADATA_API_KEY;
    expect(await pollSupadataJob(ctx, 'job-1')).toBe('pending');
  });
});

describe('VideoDownCut', () => {
  it('makes no request while the flag is off', async () => {
    expect(await vdcDownloadVideo(ctx, ctx.videoUrl)).toEqual({ success: false });
    expect(await vdcRequestTranscription(ctx, 'x')).toEqual({ success: false });
    expect(await vdcCheckTranscriptionStatusOnce(ctx, 'x')).toEqual({
      success: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
