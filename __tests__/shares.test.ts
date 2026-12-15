import './helpers/safe-env';
import type { FastifyInstance } from 'fastify';

jest.mock('../src/config/redis.config', () => ({
  initializeConnections: jest.fn(async () => {}),
  disconnectConnections: jest.fn(async () => {}),
  cacheService: undefined,
}));
jest.mock('../src/services/video.service', () => ({
  getVideoState: jest.fn(),
}));
jest.mock('../src/services/share.service', () => ({
  ...jest.requireActual('../src/services/share.service'),
  openShare: jest.fn(),
  closeShare: jest.fn(),
  readShared: jest.fn(),
  reportShare: jest.fn(),
}));

import { buildServer } from '../src/server';
import {
  closeShare,
  openShare,
  readShared,
  reportShare,
  toPublicSummary,
} from '../src/services/share.service';
import { getVideoState } from '../src/services/video.service';

// The queries, the index and the cut by person need a real database: scripts/api-share-check.ts, in the workspace.
const mocked = (fn: unknown) => fn as jest.Mock;
const ID = 'aB3dE5gH7jK9mN1p';

const quote = (n: number) =>
  Array.from({ length: n }, (_, i) => `palavra${i}`).join(' ');

const row = {
  isOpen: true,
  title: 'Aula',
  youtubeId: 'jNQXAC9IVRw',
  duration: null,
  language: null,
  channelName: 'Canal',
  channelUrl: 'https://evil.example/@canal',
  summary: { thesis: 'Tese', text: 'Texto', topics: ['a'], metrics: ['private'] },
  sections: [
    {
      title: 'Parte',
      startSeconds: 0,
      items: [1, 2, 3].map((n) => ({
        label: `P${n}`,
        text: 't',
        startSeconds: n,
        evidence: quote(30),
        confidence: 0.4,
      })),
    },
  ],
};

describe('what a visitor gets', () => {
  it('is built field by field: nothing new in the analysis goes out by itself', () => {
    const shown = toPublicSummary(row);
    expect(Object.keys(shown).sort()).toEqual(
      ['channel', 'duration', 'language', 'sections', 'summary', 'title', 'youtubeId'].sort()
    );
    expect(JSON.stringify(shown)).not.toMatch(/private|confidence|evil/);
    expect(shown.language).toBe('pt-BR');
  });

  it('quotes the video twice a part at most, 20 words each, and keeps every time', () => {
    const [part] = toPublicSummary(row).sections;
    const quotes = part.items.map((item) => item.evidence);
    expect(quotes[0]).toBe(`${quote(20)}…`);
    expect(quotes[1]).toBeDefined();
    expect(quotes[2]).toBeUndefined();
    expect(part.items.map((item) => item.startSeconds)).toEqual([1, 2, 3]);
  });
});

describe('the routes', () => {
  let app: FastifyInstance;
  let authorization: string;
  beforeAll(async () => {
    app = buildServer();
    await app.ready();
    authorization = `Bearer ${app.jwt.sign({ userId: 1, email: 'ana@example.com' })}`;
  });
  afterAll(() => app.close());
  beforeEach(() => {
    jest.clearAllMocks();
    mocked(getVideoState).mockResolvedValue({ id: 5, userId: 1 });
  });

  const share = (method: 'POST' | 'DELETE', headers = { authorization }) =>
    app.inject({ method, url: '/video/5/share', headers });

  it('only the owner of the video opens and closes its link', async () => {
    for (const method of ['POST', 'DELETE'] as const) {
      expect((await app.inject({ method, url: '/video/5/share' })).statusCode).toBe(401);
      mocked(getVideoState).mockResolvedValueOnce({ id: 5, userId: 2 });
      expect((await share(method)).statusCode).toBe(403);
      mocked(getVideoState).mockResolvedValueOnce(null);
      expect((await share(method)).statusCode).toBe(404);
    }
    expect(openShare).not.toHaveBeenCalled();
    expect(closeShare).not.toHaveBeenCalled();
  });

  it.each([
    ['NOT_SHAREABLE', 409],
    ['SHARE_BLOCKED', 403],
    ['SHARE_LIMIT', 429],
    ['VIDEO_NOT_PUBLIC', 422],
    ['YOUTUBE_UNREACHABLE', 503],
  ])('%s answers %i with its code', async (refused, status) => {
    mocked(openShare).mockResolvedValue({ refused });
    const res = await share('POST');
    expect([res.statusCode, res.json().code]).toEqual([status, refused]);
  });

  it('opening is 201 the first time and 200 after; closing says whether the page is gone', async () => {
    mocked(openShare)
      .mockResolvedValueOnce({ shareId: ID, created: true })
      .mockResolvedValueOnce({ shareId: ID, created: false });
    expect((await share('POST')).statusCode).toBe(201);
    expect((await share('POST')).statusCode).toBe(200);
    mocked(closeShare).mockResolvedValue(false);
    expect((await share('DELETE')).json()).toEqual({ purged: false });
  });

  it('a link needs no account, is never stored on the way and never indexed', async () => {
    mocked(readShared)
      .mockResolvedValueOnce(toPublicSummary(row))
      .mockResolvedValueOnce('gone')
      .mockResolvedValueOnce('missing');
    for (const status of [200, 410, 404]) {
      const res = await app.inject({ url: `/shared/${ID}` });
      expect(res.statusCode).toBe(status);
      expect(res.headers).toMatchObject({ 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
    }
  });

  it('a report is accepted, limited, and refused without words', async () => {
    const send = (payload: object) =>
      app.inject({ method: 'POST', url: `/shared/${ID}/report`, payload });
    mocked(reportShare).mockResolvedValueOnce('kept').mockResolvedValueOnce('too_many');
    expect((await send({ reason: 'rights', message: 'mine' })).statusCode).toBe(202);
    expect((await send({ reason: 'rights', message: 'mine' })).statusCode).toBe(429);
    expect((await send({ reason: 'rights', message: '  ' })).statusCode).toBe(400);
    expect((await send({ reason: 'spam', message: 'x' })).statusCode).toBe(400);
    expect(reportShare).toHaveBeenCalledTimes(2);
  });
});
