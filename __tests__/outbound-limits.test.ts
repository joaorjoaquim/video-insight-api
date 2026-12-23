import { readdirSync, readFileSync } from 'fs';
import path from 'path';

const SRC = path.join(__dirname, '..', 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return entry.name.endsWith('.ts') ? [file] : [];
  });
}

/** The text of every `fetch(...)` call in a file, up to its matching parenthesis. */
function fetchCalls(source: string): string[] {
  const calls: string[] = [];
  const call = /(?<![\w.])(?:globalThis\.|global\.)?fetch\(/g;
  for (const match of source.matchAll(call)) {
    let depth = 0;
    let end = match.index + match[0].length - 1;
    do {
      if (source[end] === '(') depth++;
      if (source[end] === ')') depth--;
      end++;
    } while (depth > 0 && end < source.length);
    calls.push(source.slice(match.index, end));
  }
  return calls;
}

// A call without a time limit can hold a function until the platform kills it, with the video charged and unfinished.
// What this can see is the signal; that it is a timeout is each call site's own spec.
describe('calls to other services', () => {
  const calls = sourceFiles(SRC).flatMap((file) =>
    fetchCalls(readFileSync(file, 'utf8')).map((call) => ({
      file: path.relative(SRC, file).replace(/\\/g, '/'),
      call,
    }))
  );

  it('are found by this test', () => {
    expect(calls.length).toBeGreaterThanOrEqual(11);
  });

  it('all carry a signal', () => {
    const unlimited = calls
      .filter(({ call }) => !/\bsignal\b/.test(call))
      .map(({ file, call }) => `${file}: ${call.slice(0, 60)}`);
    expect(unlimited).toEqual([]);
  });
});
