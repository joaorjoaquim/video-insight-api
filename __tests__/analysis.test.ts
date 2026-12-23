import './helpers/safe-env';

const createCompletion = jest.fn();
const openAIOptions = jest.fn();
jest.mock('openai', () => ({
  OpenAI: jest.fn((options) => {
    openAIOptions(options);
    return { chat: { completions: { create: createCompletion } } };
  }),
}));
jest.mock('../src/lib/log-video-event', () => ({
  logVideoEvent: jest.fn(async () => {}),
}));

import { z } from 'zod';
import { logVideoEvent } from '../src/lib/log-video-event';
import { untimedLines } from '../src/lib/untimed-lines';
import {
  analyzeTranscript,
  toParts,
  toSeconds,
} from '../src/services/analysis/analyze';
import { askModel } from '../src/services/analysis/ask-model';
import { setOverrides } from '../src/config/pipeline-limits';
import { createQuoteFinder } from '../src/services/analysis/locate-quote';

const mocked = (fn: unknown) => fn as jest.Mock;
const request = jest.spyOn(global, 'fetch');

const gemini = (value: unknown, { finishReason = 'STOP', tokens = 10 } = {}) =>
  new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              { text: typeof value === 'string' ? value : JSON.stringify(value) },
            ],
          },
          finishReason,
        },
      ],
      usageMetadata: { promptTokenCount: tokens, candidatesTokenCount: tokens },
    })
  );
const refusal = (status: number) => new Response('{}', { status });
const openai = (value: unknown) => ({
  choices: [
    { message: { content: JSON.stringify(value) }, finish_reason: 'stop' },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 4 },
});
const modelsAsked = () =>
  request.mock.calls.map(([url]) => /models\/(.+):/.exec(String(url))?.[1]);

beforeEach(() => {
  jest.clearAllMocks();
  request.mockReset();
  createCompletion.mockReset();
  process.env.GEMINI_API_KEY = 'key';
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
});
afterEach(() => jest.useRealTimers());
afterAll(() => request.mockRestore());

/** Lets the pause between tries go by without waiting for it. */
async function settle<T>(work: Promise<T>): Promise<T> {
  const done = work.then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  await jest.advanceTimersByTimeAsync(5_000);
  const result = await done;
  if ('error' in result) throw result.error;
  return result.value;
}

describe('askModel', () => {
  const question = {
    name: 'test',
    prompt: 'the secret transcript',
    schema: z.object({ ok: z.boolean() }),
    jsonSchema: {},
    maxOutputTokens: 100,
  };
  const ask = (deadline = Date.now() + 60_000) => {
    const tokens: number[] = [];
    return settle(
      askModel(question, { deadline, onTokens: (n) => tokens.push(n) })
    ).then((answer) => ({ ...answer, tokens }));
  };

  it('asks once when the answer is good', async () => {
    request.mockResolvedValueOnce(gemini({ ok: true }));
    const answer = await ask();
    expect(answer).toMatchObject({
      value: { ok: true },
      model: 'gemini-3.5-flash-lite',
      tokensUsed: 20,
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('asks the sibling, then the first again, then OpenAI while Google is overloaded', async () => {
    request.mockImplementation(async () => refusal(503));
    createCompletion.mockResolvedValue(openai({ ok: true }));
    const answer = await ask();
    expect(modelsAsked()).toEqual([
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.5-flash-lite',
    ]);
    expect(answer.model).toBe('gpt-4o-mini');
    expect(openAIOptions).toHaveBeenCalledWith(
      expect.objectContaining({ maxRetries: 0 })
    );
  });

  it.each([400, 429])(
    'does not ask a model again after a %i',
    async (status) => {
      request.mockImplementation(async () => refusal(status));
      createCompletion.mockResolvedValue(openai({ ok: true }));
      await ask();
      expect(modelsAsked()).toEqual([
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
      ]);
      expect(createCompletion).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['cut short', gemini({ ok: true }, { finishReason: 'MAX_TOKENS' })],
    ['not JSON', gemini('{"ok": tr')],
    ['off the schema', gemini({ ok: 'yes' })],
    ['empty', new Response('{}')],
  ])('throws away an answer that is %s, and counts its tokens', async (_, bad) => {
    request.mockResolvedValueOnce(bad).mockResolvedValueOnce(gemini({ ok: true }));
    const answer = await ask();
    expect(answer.value).toEqual({ ok: true });
    expect(answer.tokens).toHaveLength(2);
  });

  it('never reaches the paid model while it is switched off', async () => {
    setOverrides({ PAID_FALLBACK_ENABLED: 'false' });
    try {
      request.mockImplementation(async () => refusal(503));
      createCompletion.mockResolvedValue(openai({ ok: true }));
      await expect(ask()).rejects.toThrow('Gemini answered 503');
      expect(modelsAsked()).toEqual([
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-3.5-flash-lite',
      ]);
      expect(createCompletion).not.toHaveBeenCalled();
    } finally {
      setOverrides({});
    }
  });

  it('starts nothing past the deadline', async () => {
    await expect(ask(Date.now() - 1)).rejects.toThrow('deadline');
    expect(request).not.toHaveBeenCalled();
    expect(createCompletion).not.toHaveBeenCalled();
  });

  it('gives up when nobody answers, and never logs what was asked', async () => {
    request.mockImplementation(async () => refusal(503));
    createCompletion.mockRejectedValue(
      Object.assign(new Error('Incorrect key sk-abc, org-123'), { status: 401 })
    );
    await expect(ask()).rejects.toThrow();
    expect(mocked(logVideoEvent)).toHaveBeenCalledTimes(4);
    const logged = JSON.stringify(mocked(logVideoEvent).mock.calls);
    expect(logged).not.toMatch(/secret|sk-abc|org-123/);
    expect(logged).toContain('Error 401');
  });
});

describe('createQuoteFinder', () => {
  const lines = [
    'Olá, pessoal.',
    'A casa é asilo inviolável do indivíduo,',
    'ninguém nela podendo penetrar sem consentimento.',
    'E assim terminamos.',
  ];
  const find = createQuoteFinder(lines);
  const all = { from: 0, to: 3 };

  it('ignores case, accents and punctuation, and crosses lines', () => {
    expect(find('ASILO INVIOLAVEL do individuo; ninguem nela', all)).toEqual({
      line: 1,
      text: 'asilo inviolável do indivíduo, ninguém nela',
    });
  });

  it('gives back the words that were said, not the ones the model wrote', () => {
    const found = find(
      'A casa é asilo inviolável do indivíduo ninguém nela podendo entrar sem',
      all
    );
    expect(found?.text).toContain('podendo penetrar sem');
    expect(found?.text).not.toContain('entrar sem consentimento');
  });

  it('refuses what was not said, and quotes too short to prove anything', () => {
    expect(find('a casa pode ser invadida a qualquer hora do dia', all)).toBeNull();
    expect(find('A casa é', all)).toBeNull();
  });

  it('prefers the part the point came from', () => {
    const twice = createQuoteFinder(['um dois três quatro', 'x', 'um dois três quatro']);
    expect(twice('um dois três quatro', { from: 1, to: 2 })?.line).toBe(2);
    expect(twice('um dois três quatro', { from: 1, to: 1 })?.line).toBe(0);
  });
});

describe('analyzeTranscript', () => {
  const segments = [
    { time: '00:00', text: 'Hoje vamos falar de limites de funções.' },
    { time: '00:09', text: 'O limite olha a vizinhança do ponto, não o ponto.' },
    { time: '73:05', text: 'A derivada é a taxa de variação instantânea.' },
  ];
  const outline = {
    thesis: 'O limite descreve a vizinhança.',
    summary: ['Primeiro.', 'Segundo.'],
    topics: ['Limites', 'Derivadas'],
    names: ['Dona Vizinhança'],
    parts: [
      { title: 'Limites', firstLine: 0 },
      { title: 'Derivadas', firstLine: 2 },
    ],
  };
  const points = (quote: string) => ({
    points: [{ label: 'Ideia', text: 'Explicação.', quote }],
  });
  const run = (input: Record<string, unknown> = {}) =>
    settle(
      analyzeTranscript({
        segments,
        title: 'Aula',
        language: 'pt-BR',
        deadline: Date.now() + 60_000,
        ...input,
      })
    );
  const promptOf = (call: number) =>
    JSON.parse(String(request.mock.calls[call][1]?.body)).contents[0].parts[0]
      .text;

  it('tells each part the names of the whole and the subjects of the others', async () => {
    request
      .mockResolvedValueOnce(gemini(outline))
      .mockResolvedValueOnce(gemini({ points: [] }))
      .mockResolvedValueOnce(gemini({ points: [] }));
    await run();
    expect(promptOf(1)).toContain('about "Limites". Other parts cover ["Derivadas"]');
    expect(promptOf(2)).toContain('about "Derivadas". Other parts cover ["Limites"]');
    for (const call of [1, 2]) expect(promptOf(call)).toContain('["Dona Vizinhança"]');

    request.mockClear();
    request
      .mockResolvedValueOnce(gemini({ ...outline, names: [], parts: [outline.parts[0]] }))
      .mockResolvedValueOnce(gemini({ points: [] }));
    await run();
    expect(promptOf(1)).not.toMatch(/Other parts|writes these names/);
  });

  it('builds every field from the outline and the proven points', async () => {
    request
      .mockResolvedValueOnce(gemini(outline))
      .mockResolvedValueOnce(gemini(points('A VIZINHANCA do ponto nao o ponto')))
      .mockResolvedValueOnce(gemini(points('a taxa de variação instantânea')));
    const result = await run();

    expect(result).toMatchObject({
      complete: true,
      model: 'gemini-3.5-flash-lite',
      tokensUsed: 60,
    });
    expect(result.dashboard.summary).toEqual({
      thesis: outline.thesis,
      text: 'Primeiro.\n\nSegundo.',
      topics: outline.topics,
      metrics: [],
    });
    expect(result.dashboard.insights.sections).toEqual([
      {
        title: 'Limites',
        icon: '',
        startSeconds: 0,
        items: [
          {
            label: 'Ideia',
            text: 'Explicação.',
            evidence: 'a vizinhança do ponto, não o ponto',
            startSeconds: 9,
          },
        ],
      },
      expect.objectContaining({ title: 'Derivadas', startSeconds: 4385 }),
    ]);
    expect(result.dashboard.mindMap).toEqual({
      root: outline.thesis,
      branches: [
        {
          label: 'Limites',
          startSeconds: 0,
          children: [{ label: 'Ideia', startSeconds: 9 }],
        },
        {
          label: 'Derivadas',
          startSeconds: 4385,
          children: [{ label: 'Ideia', startSeconds: 4385 }],
        },
      ],
    });
    // Each part is asked about with its own lines only.
    expect(promptOf(1)).toContain('1|O limite olha');
    expect(promptOf(1)).not.toContain('2|A derivada');
  });

  it('drops a point whose quote nobody said', async () => {
    request
      .mockResolvedValueOnce(gemini(outline))
      .mockResolvedValueOnce(gemini(points('limites são sempre iguais a zero no infinito')))
      .mockResolvedValueOnce(gemini({ points: [] }));
    const { dashboard, complete } = await run();
    expect(dashboard.insights.sections.map((s) => s.items)).toEqual([[], []]);
    // Nothing could be proven, so nobody else should be handed this one.
    expect(complete).toBe(false);
  });

  it('is complete when there was nothing to learn', async () => {
    request
      .mockResolvedValueOnce(gemini(outline))
      .mockResolvedValueOnce(gemini({ points: [] }))
      .mockResolvedValueOnce(gemini({ points: [] }));
    expect((await run()).complete).toBe(true);
  });

  it('writes in the language asked for', async () => {
    request.mockImplementation(async () => gemini(outline));
    await run({ language: 'en' }).catch(() => {});
    expect(promptOf(0)).toContain('Write everything in English');
  });

  it('keeps a part whose points failed and says the analysis is not complete', async () => {
    createCompletion.mockRejectedValue(new Error('down'));
    request.mockImplementation(async (_, init) => {
      const prompt = JSON.parse(String(init?.body)).contents[0].parts[0].text;
      if (prompt.includes('number of the line where it begins')) return gemini(outline);
      return prompt.includes('about "Derivadas"')
        ? refusal(503)
        : gemini(points('a vizinhança do ponto, não o ponto'));
    });
    const { dashboard, complete } = await run();
    expect(complete).toBe(false);
    expect(dashboard.insights.sections[1]).toMatchObject({
      title: 'Derivadas',
      items: [],
    });
  });

  it('fails when most parts failed', async () => {
    createCompletion.mockRejectedValue(new Error('down'));
    request
      .mockResolvedValueOnce(gemini(outline))
      .mockImplementation(async () => refusal(400));
    await expect(run()).rejects.toThrow('down');
  });

  it('invents no time for a transcript without times', async () => {
    const said = segments.map(({ text }) => ({ time: '', text }));
    request
      .mockResolvedValueOnce(gemini(outline))
      .mockResolvedValueOnce(gemini(points('a vizinhança do ponto, não o ponto')))
      .mockResolvedValueOnce(gemini({ points: [] }));
    const { dashboard } = await run({ segments: said, duration: 4400 });
    expect(JSON.stringify(dashboard)).not.toContain('startSeconds');
    expect(dashboard.insights.sections[0].items).toHaveLength(1);
    expect(promptOf(0)).toContain('about 9 consecutive part(s)');
  });
});

describe('toParts', () => {
  const part = (title: string, firstLine: number) => ({ title, firstLine });

  it('covers everything and drops what is out of order or range', () => {
    expect(
      toParts([part('a', 3), part('b', 10), part('c', 10), part('d', 5), part('e', 40), part('f', 99)], 50)
    ).toEqual([
      { title: 'a', from: 0, to: 9 },
      { title: 'b', from: 10, to: 39 },
      { title: 'e', from: 40, to: 49 },
    ]);
  });

  it('keeps nine at most', () => {
    const many = Array.from({ length: 14 }, (_, i) => part(`p${i}`, i));
    const parts = toParts(many, 100);
    expect(parts).toHaveLength(9);
    expect(parts[8].to).toBe(99);
  });
});

describe('times', () => {
  it('reads minutes past the hour and refuses anything else', () => {
    expect(toSeconds('73:05')).toBe(4385);
    expect(toSeconds('')).toBeUndefined();
    expect(toSeconds('1:02:03')).toBeUndefined();
  });

  it('cuts untimed text in lines without giving them a time', () => {
    const lines = untimedLines(`Uma frase. Outra! ${'palavra '.repeat(80)}`);
    expect(lines.slice(0, 2)).toEqual([
      { time: '', text: 'Uma frase.' },
      { time: '', text: 'Outra!' },
    ]);
    expect(lines.length).toBeGreaterThan(4);
    expect(Math.max(...lines.map((line) => line.text.length))).toBeLessThanOrEqual(200);
  });
});
