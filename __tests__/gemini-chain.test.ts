import './helpers/safe-env';

jest.mock('../src/lib/log-video-event', () => ({
  logVideoEvent: jest.fn(async () => {}),
}));
jest.mock('../src/config/db.config', () => ({
  connectionSource: {
    transaction: jest.fn(),
    getRepository: jest.fn(),
    query: jest.fn(async () => []),
  },
}));

import { logVideoEvent } from '../src/lib/log-video-event';
import { setOverrides } from '../src/config/pipeline-limits';
import { connectionSource } from '../src/config/db.config';
import {
  assembleTranscript,
  detectLanguage,
  durationFromTokens,
  estimateDuration,
  extractYouTubeId,
  faultOf,
  geminiTranscript,
  parseTranscript,
  planWindows,
  pollSupadataJob,
  releaseDailyMinutes,
  reserveAnalysis,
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

/** The whole answer: what was kept, and why nothing more could be. */
const attempt = (duration: number, deadline = Date.now() + 150_000) =>
  geminiTranscript(ctx, ID, duration, deadline);

const transcribe = async (duration: number) =>
  (await attempt(duration)).windows;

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
  const MIDDLE = [{ start: 300, end: 600 }];

  it('asks once per window and joins the answers in order', async () => {
    const sent = gemini(900, () => undefined);
    const result = await transcribe(900);

    expect(sent.map(({ start, end }) => [start, end])).toEqual([
      [0, 300],
      [300, 600],
      [600, null],
    ]);
    expect(sent.every((request) => request.temperature === 0)).toBe(true);
    expect(result.missing).toEqual([]);
    expect(result.segments.map((s) => s.seconds)).toEqual(
      Array.from({ length: 30 }, (_, i) => i * 30)
    );
  });

  it('keeps asking while Google is overloaded, up to 4 times', async () => {
    let sent = gemini(900, ({ start }, nth) =>
      start === 300 && nth < 3 ? json(503) : undefined
    );
    let result = await transcribe(900);
    expect(sent.filter((request) => request.start === 300)).toHaveLength(4);
    expect(result.missing).toEqual([]);

    sent = gemini(900, ({ start }) => (start === 300 ? json(503) : undefined));
    result = await transcribe(900);
    expect(sent.filter((request) => request.start === 300)).toHaveLength(4);
    expect(result.missing).toEqual(MIDDLE);
  });

  it('stops repeating when the deadline is close', async () => {
    const sent = gemini(900, ({ start }) =>
      start === 300 ? json(503) : undefined
    );
    await geminiTranscript(ctx, ID, 900, Date.now() + 18_000);
    expect(sent.filter((request) => request.start === 300)).toHaveLength(1);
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
    expect(result.missing).toEqual([]);
  });

  it('still splits a window that was overloaded first, and only loses the bad half', async () => {
    gemini(900, ({ start, end }, nth) => {
      if (start === 300 && end === 600) {
        return nth === 0 ? json(503) : answer('', 'RECITATION');
      }
      return start === 450 ? answer('', 'RECITATION') : undefined;
    });
    const result = await transcribe(900);
    expect(result.missing).toEqual([{ start: 450, end: 600 }]);
  });

  it('repeats a lost answer once and never splits it', async () => {
    const sent = gemini(900, ({ start }, nth) => {
      if (start !== 300) return undefined;
      if (nth === 0) throw new Error('timeout');
      return answer('', 'RECITATION');
    });
    const result = await transcribe(900);
    expect(sent.filter((request) => request.start === 300)).toHaveLength(2);
    expect(sent.some((request) => request.start === 450)).toBe(false);
    expect(result.missing).toEqual(MIDDLE);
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

  it('counts a silent window as missing without asking again', async () => {
    const sent = gemini(900, ({ start }) =>
      start === 300 ? answer('') : undefined
    );
    expect((await transcribe(900)).missing).toEqual(MIDDLE);
    expect(sent).toHaveLength(3);
  });

  it('after a rate limit sends nothing new and keeps the windows in flight', async () => {
    const sent = gemini(5400, ({ start }) =>
      start === 300 ? json(429) : undefined
    );
    const result = await transcribe(5400);
    expect(sent.length).toBeLessThan(18);
    expect(result.segments.length).toBeGreaterThan(0);
    expect(result.segments.length).toBe((sent.length - 1) * 10);
    expect(result.missing).toHaveLength(18 - (sent.length - 1));
    expect(logVideoEvent).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 'PROVIDER_RATE_LIMITED' })
    );
  });

  it('gives everything up when Google refuses the request itself', async () => {
    gemini(900, ({ start }) => (start === 300 ? json(400) : undefined));
    expect(await transcribe(900)).toBeNull();
  });

  it('asks again, naming the language, for a window that came translated', async () => {
    const sent = gemini(900, ({ start, end }, nth) =>
      start === 300 && nth === 0 ? answer(speech(start, end, EN)) : undefined
    );
    const result = await transcribe(900);
    expect(sent).toHaveLength(4);
    expect(sent[3].prompt).toContain('The speaker talks in Portuguese.');
    expect(result.segments.some((s) => s.text.includes(EN))).toBe(false);
  });

  it('keeps the translated window when the second answer fails', async () => {
    gemini(900, ({ start, end }, nth) => {
      if (start !== 300) return undefined;
      return nth === 0 ? answer(speech(start, end, EN)) : json(429);
    });
    const result = await transcribe(900);
    expect(result.missing).toEqual([]);
    expect(result.segments.some((s) => s.text.includes(EN))).toBe(true);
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
    expect((await attempt(900, Date.now() - 1)).windows).toBeNull();
    delete process.env.GEMINI_API_KEY;
    expect(await transcribe(900)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('why a transcript could not be made', () => {
  it.each<[string[], number, string | null]>([
    [['silent', 'silent', 'silent'], 0, 'no_speech'],
    [['good', 'silent'], 2, 'no_speech'],
    [['good'], 2, 'no_speech'],
    [['good', 'silent'], 3, null],
    [['good', 'good'], 40, null],
    [['silent', 'unusable'], 0, null],
    [['unusable', 'unusable'], 0, null],
    [['good', 'refused'], 10, 'busy'],
    [['silent', 'overloaded'], 0, 'busy'],
    [['dropped'], 0, 'busy'],
    [['good', 'unusable', 'refused'], 10, 'busy'],
    [[], 0, null],
  ])('windows %j with %i lines: %s', (kinds, lines, fault) => {
    expect(faultOf(kinds as Parameters<typeof faultOf>[0], lines)).toBe(fault);
  });

  it('hears nothing in any window: no speech, nothing kept', async () => {
    const sent = gemini(900, () => answer(''));
    expect(await attempt(900)).toEqual({
      windows: null,
      fault: 'no_speech',
      unansweredSeconds: 0,
    });
    expect(sent).toHaveLength(3);
  });

  it('a short video with two lines is no speech, and its lines are kept', async () => {
    gemini(200, () => answer(`${stamp(0)} ${PT}\n${stamp(100)} ${PT}`));
    const { windows, fault } = await attempt(200);
    expect(fault).toBe('no_speech');
    expect(windows?.segments).toHaveLength(2);
    expect(windows?.missing).toEqual([]);
  });

  it('asks a short video once more before believing its only window is silent', async () => {
    let sent = gemini(200, (_request, nth) => (nth === 0 ? answer('') : undefined));
    let result = await attempt(200);
    expect(sent).toHaveLength(2);
    expect(result.fault).toBeNull();
    expect(result.windows?.missing).toEqual([]);

    sent = gemini(200, () => answer(''));
    result = await attempt(200);
    expect(sent).toHaveLength(2);
    expect(result).toEqual({
      windows: null,
      fault: 'no_speech',
      unansweredSeconds: 0,
    });
  });

  it('a rate limit is busy', async () => {
    gemini(5400, ({ start }) => (start === 300 ? json(429) : undefined));
    expect((await attempt(5400)).fault).toBe('busy');
  });

  it('an overload that outlasts its repeats is busy', async () => {
    gemini(900, ({ start }) => (start === 300 ? json(503) : undefined));
    const { windows, fault } = await attempt(900);
    expect(fault).toBe('busy');
    expect(windows?.missing).toEqual([{ start: 300, end: 600 }]);
  });

  it('nothing sent past the deadline is busy', async () => {
    gemini(900, () => undefined);
    expect(await attempt(900, Date.now() - 1)).toEqual({
      windows: null,
      fault: 'busy',
      unansweredSeconds: 900,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a refusal of the request itself has no fault', async () => {
    gemini(900, ({ start }) => (start === 300 ? json(400) : undefined));
    // The window Google refused was never heard; the two others had already been answered.
    expect(await attempt(900)).toEqual({
      windows: null,
      fault: null,
      unansweredSeconds: 300,
    });
  });

  it('a blocked window has no fault', async () => {
    gemini(900, ({ start }) =>
      start >= 300 && start < 600 ? answer('', 'RECITATION') : undefined
    );
    const { windows, fault } = await attempt(900);
    expect(fault).toBeNull();
    expect(windows?.missing).toHaveLength(2);
  });

  it('a whole transcript has no fault', async () => {
    gemini(900, () => undefined);
    expect((await attempt(900)).fault).toBeNull();
  });

  it('without a key: no fault, no request', async () => {
    delete process.env.GEMINI_API_KEY;
    expect(await attempt(900)).toEqual({
      windows: null,
      fault: null,
      unansweredSeconds: 900,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('what the attempt did not use', () => {
  const unused = async (duration: number) =>
    (await attempt(duration)).unansweredSeconds;

  it('is nothing when every window was answered', async () => {
    gemini(900, () => undefined);
    expect(await unused(900)).toBe(0);
  });

  it('is nothing for a window that was silent, blocked or lost', async () => {
    gemini(900, ({ start }) => (start === 300 ? answer('') : undefined));
    expect(await unused(900)).toBe(0);

    gemini(900, ({ start }) =>
      start >= 300 && start < 600 ? answer('', 'RECITATION') : undefined
    );
    expect(await unused(900)).toBe(0);

    gemini(900, ({ start }) => {
      if (start === 300) throw new Error('timeout');
      return undefined;
    });
    expect(await unused(900)).toBe(0);
  });

  it('is every window refused after a rate limit', async () => {
    const sent = gemini(5400, ({ start }) => (start === 300 ? json(429) : undefined));
    const { unansweredSeconds } = await attempt(5400);
    // Counted from what reached the fake Google: of 18 windows of 300 s, every one sent but the refused one was heard.
    const heard = sent.length - 1;
    expect(heard).toBeGreaterThan(0);
    expect(heard).toBeLessThan(17);
    expect(unansweredSeconds).toBe((18 - heard) * 300);
  });

  it('is a window that stayed overloaded, and one refused after an overload', async () => {
    gemini(900, ({ start }) => (start === 300 ? json(503) : undefined));
    expect(await unused(900)).toBe(300);

    gemini(900, ({ start }, nth) => {
      if (start !== 300) return undefined;
      return nth === 0 ? json(503) : json(429);
    });
    expect(await unused(900)).toBe(300);
  });

  it('keeps a window lost after an overload, whatever its repeat gets', async () => {
    gemini(900, ({ start }, nth) => {
      if (start !== 300) return undefined;
      if (nth === 0) return json(503);
      if (nth === 1) throw new Error('timeout');
      return json(429);
    });
    expect(await unused(900)).toBe(0);
  });

  it('keeps a lost answer whose repeat is refused', async () => {
    gemini(900, ({ start }, nth) => {
      if (start !== 300) return undefined;
      if (nth === 0) throw new Error('timeout');
      return json(429);
    });
    const result = await attempt(900);
    expect(result.fault).toBe('busy');
    expect(result.unansweredSeconds).toBe(0);
  });

  it('keeps a blocked window whose halves are refused', async () => {
    gemini(900, ({ start, end }) => {
      if (start === 300 && end === 600) return answer('', 'RECITATION');
      return start >= 300 && start < 600 ? json(429) : undefined;
    });
    const result = await attempt(900);
    expect(result.fault).toBe('busy');
    expect(result.unansweredSeconds).toBe(0);
  });

  it("keeps a short video's silent window whose second request is refused", async () => {
    gemini(200, (_request, nth) => (nth === 0 ? answer('') : json(429)));
    const result = await attempt(200);
    expect(result.fault).toBe('busy');
    expect(result.unansweredSeconds).toBe(0);
  });
});

describe('assembleTranscript', () => {
  const spoken = (start: number, end: number) => parseTranscript(speech(start, end));
  const captions = (start: number, end: number, text = 'legenda') =>
    parseTranscript(speech(start, end, text)).map((s) => ({
      time: s.time,
      text: s.text,
    }));
  const missing = [{ start: 300, end: 600 }];

  it('takes only the missing window from the captions', () => {
    const result = assembleTranscript(
      { segments: [...spoken(0, 300), ...spoken(600, 900)], missing },
      captions(0, 900),
      900
    );
    expect(result.provider).toBe('gemini');
    expect(result.segments).toHaveLength(30);
    const fromCaptions = result.segments.filter((s) => s.text.includes('legenda'));
    expect(fromCaptions.map((s) => s.time)).toEqual(
      spoken(300, 600).map((s) => s.time)
    );
  });

  it('drops the lines that spilled into a filled window', () => {
    const result = assembleTranscript(
      { segments: [...spoken(0, 330), ...spoken(600, 900)], missing },
      captions(0, 900),
      900
    );
    expect(result.segments.filter((s) => s.time === '05:00')).toHaveLength(1);
  });

  it('ignores captions in another language', () => {
    const gemini = { segments: [...spoken(0, 300), ...spoken(600, 900)], missing };
    expect(assembleTranscript(gemini, captions(0, 900, EN), 900)).toBeNull();
  });

  it('shows a hole up to 10% of the video and refuses more', () => {
    const long = { segments: [...spoken(0, 300), ...spoken(600, 5400)], missing };
    const result = assembleTranscript(long, null, 5400);
    expect(result.segments.filter((s) => s.text.includes('trecho sem'))).toEqual([
      { time: '05:00', text: '[trecho sem transcrição]' },
    ]);
    expect(result.text).not.toContain('trecho sem');

    const short = { segments: spoken(0, 300), missing: [{ start: 300, end: null }] };
    expect(assembleTranscript(short, null, 600)).toBeNull();
  });

  it('refuses a video with almost no speech', () => {
    expect(
      assembleTranscript({ segments: spoken(0, 60), missing: [] }, null, 60)
    ).toBeNull();
  });
});

describe('estimateDuration', () => {
  it.each([
    [400, 'rejected'],
    [403, 'rejected'],
    [404, 'rejected'],
    [401, 'unavailable'],
    [429, 'busy'],
    [503, 'busy'],
  ])('reads HTTP %i as %s', async (status, reason) => {
    fetchMock.mockResolvedValue(json(status));
    expect(await estimateDuration(ID)).toEqual({ ok: false, reason });
  });

  it('reads no answer as busy', async () => {
    fetchMock.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    expect(await estimateDuration(ID)).toEqual({ ok: false, reason: 'busy' });
  });

  it('is unavailable without a key, and asks nothing', async () => {
    delete process.env.GEMINI_API_KEY;
    expect(await estimateDuration(ID)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns seconds', async () => {
    fetchMock.mockResolvedValue(json(200, { totalTokens: 50405 }));
    expect(await estimateDuration(ID)).toEqual({ ok: true, seconds: 1416 });
  });
});

describe('reserveDailyMinutes', () => {
  function database(used: number, mine = 0) {
    const manager = {
      query: jest.fn(async (sql: string) =>
        sql.includes('SUM') ? [{ used, mine }] : []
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
    expect(await reserveDailyMinutes(ctx, 300)).toBe('ok');
    expect(manager.query.mock.calls[0][0]).toContain('pg_advisory_xact_lock');
    expect(manager.insert).toHaveBeenCalledTimes(1);
  });

  it('refuses what does not fit, and everything when the cap is 0', async () => {
    process.env.GEMINI_DAILY_MINUTES_CAP = '10';
    const manager = database(301);
    expect(await reserveDailyMinutes(ctx, 300)).toBe('global');
    process.env.GEMINI_DAILY_MINUTES_CAP = '0';
    database(0);
    expect(await reserveDailyMinutes(ctx, 1)).toBe('global');
    expect(manager.insert).not.toHaveBeenCalled();
  });

  it("answers with the user's own limit first", async () => {
    process.env.GEMINI_DAILY_MINUTES_CAP = '10';
    process.env.GEMINI_USER_DAILY_MINUTES = '5';
    const manager = database(600, 1);
    expect(await reserveDailyMinutes(ctx, 300)).toBe('user');
    expect(manager.insert).not.toHaveBeenCalled();
    delete process.env.GEMINI_USER_DAILY_MINUTES;
  });
});

describe('releaseDailyMinutes', () => {
  it('asks the database for one bounded row, and nothing for zero (the statement itself is proved on a real Postgres)', async () => {
    await releaseDailyMinutes(ctx, 0);
    expect(connectionSource.query).not.toHaveBeenCalled();

    await releaseDailyMinutes(ctx, 120);
    expect(connectionSource.query).toHaveBeenCalledTimes(1);
    const [sql, args] = (connectionSource.query as jest.Mock).mock.calls[0];
    expect(args).toEqual([1, 'gemini_minutes_reserved', 120]);
    // Never more than was reserved, on the reservation's own day, and once.
    expect(sql).toContain('LEAST(');
    expect(sql).toContain('r."createdAt"');
    expect(sql).toContain('NOT EXISTS');
  });
});

describe('reserveAnalysis', () => {
  const database = (used: number, mine = 0) => {
    const manager = {
      query: jest.fn(async (sql: string) =>
        sql.includes('COUNT') ? [{ used, mine }] : []
      ),
      insert: jest.fn(),
    };
    (connectionSource.transaction as jest.Mock).mockImplementation(
      (run: (m: typeof manager) => unknown) => run(manager)
    );
    return manager;
  };

  it('counts up to 150 a day, under the lock', async () => {
    const manager = database(149, 19);
    expect(await reserveAnalysis(ctx)).toBe('ok');
    expect(manager.query.mock.calls[0][0]).toContain('pg_advisory_xact_lock');
    expect(manager.insert).toHaveBeenCalledTimes(1);
  });

  it('refuses the 151st and stores nothing', async () => {
    const manager = database(150);
    expect(await reserveAnalysis(ctx)).toBe('global');
    expect(manager.insert).not.toHaveBeenCalled();
  });

  it("refuses one person's 21st, so nobody uses up everyone's", async () => {
    const manager = database(20, 20);
    expect(await reserveAnalysis(ctx)).toBe('user');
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

  it('says busy for a limit, an overload and no answer', async () => {
    fetchMock.mockResolvedValueOnce(json(429));
    expect(await supadataCaptions(ctx)).toEqual({ busy: true });
    fetchMock.mockResolvedValueOnce(json(503));
    expect(await supadataCaptions(ctx)).toEqual({ busy: true });
    fetchMock.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    expect(await supadataCaptions(ctx)).toEqual({ busy: true });
  });

  it('says nothing for a video without captions, an empty answer or no key', async () => {
    fetchMock.mockResolvedValueOnce(json(404));
    expect(await supadataCaptions(ctx)).toBeNull();
    fetchMock.mockResolvedValueOnce(json(200, { content: [] }));
    expect(await supadataCaptions(ctx)).toBeNull();
    delete process.env.SUPADATA_API_KEY;
    expect(await supadataCaptions(ctx)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks for no captions while they are switched off, and still checks a job already queued', async () => {
    setOverrides({ CAPTIONS_ENABLED: 'false' });
    try {
      expect(await supadataCaptions(ctx)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      fetchMock.mockResolvedValueOnce(json(200, { status: 'failed' }));
      expect(await pollSupadataJob(ctx, 'job-1')).toBe('failed');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      setOverrides({});
    }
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
