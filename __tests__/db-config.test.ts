import './helpers/safe-env';

jest.mock('../src/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const NAMES = ['NODE_ENV', 'VERCEL', 'DB_HOST'] as const;
const before = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));

function sourcesWith(env: Partial<Record<(typeof NAMES)[number], string>>) {
  for (const name of NAMES) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
  let options: Array<{ synchronize?: boolean; installExtensions?: boolean }> = [];
  jest.isolateModules(() => {
    const { WriteDataSource, ReadDataSource } = require('../src/config/db.config');
    options = [WriteDataSource.options, ReadDataSource.options];
  });
  return options.map(({ synchronize, installExtensions }) => [synchronize, installExtensions]);
}

afterEach(() => {
  for (const name of NAMES) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
});

describe('who may change the tables', () => {
  const ON = [[true, true], [true, true]];
  const OFF = [[false, false], [false, false]];

  it('a developer on a local database', () => {
    expect(sourcesWith({ NODE_ENV: 'development', DB_HOST: 'localhost' })).toEqual(ON);
    expect(sourcesWith({ NODE_ENV: 'development', DB_HOST: '127.0.0.1' })).toEqual(ON);
    expect(sourcesWith({ NODE_ENV: 'development' })).toEqual(ON);
  });

  it.each([
    ['development on Vercel', { NODE_ENV: 'development', VERCEL: '1', DB_HOST: 'localhost' }],
    ['development against a remote host', { NODE_ENV: 'development', DB_HOST: 'db.example.com' }],
    ['production', { NODE_ENV: 'production', DB_HOST: 'localhost' }],
    ['test', { NODE_ENV: 'test', DB_HOST: 'localhost' }],
    ['no mode at all', { DB_HOST: 'localhost' }],
  ])('nobody else: %s', (_name, env) => {
    expect(sourcesWith(env)).toEqual(OFF);
  });
});
