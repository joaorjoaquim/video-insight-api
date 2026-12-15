const MIN_WORDS = 4;
const MIN_MATCH = 0.85;

interface Word {
  text: string;
  line: number;
  start: number;
  end: number;
}

export interface LineRange {
  from: number;
  to: number;
}

export interface FoundQuote {
  line: number;
  /** The words as they are in the transcript. */
  text: string;
}

const plain = (text: string) =>
  text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const wordsOf = (text: string) => [
  ...text.normalize('NFC').matchAll(/[\p{L}\p{N}]+/gu),
];

/**
 * Finds a quote in the transcript, comparing words without case, accents or punctuation. One slip of the model is
 * forgiven, a quote that is not there is not: 85% of its words must match, each in its place. What comes back is
 * the transcript's own text, so a word the model changed never reaches anybody.
 */
export function createQuoteFinder(rawLines: string[]) {
  const lines = rawLines.map((line) => line.normalize('NFC'));
  const words: Word[] = lines.flatMap((text, line) =>
    wordsOf(text).map((match) => ({
      text: plain(match[0]),
      line,
      start: match.index,
      end: match.index + match[0].length,
    }))
  );

  const search = (quote: string[], first: number, end: number) => {
    let best = Math.ceil(quote.length * MIN_MATCH) - 1;
    let at: number | null = null;
    for (let start = first; start + quote.length <= end; start++) {
      let hits = 0;
      for (let i = 0; i < quote.length; i++) {
        if (words[start + i].text === quote[i]) hits++;
        else if (hits + quote.length - i - 1 <= best) break;
      }
      if (hits > best) {
        best = hits;
        at = start;
        if (hits === quote.length) break;
      }
    }
    return at;
  };

  const textBetween = (first: Word, last: Word) => {
    if (first.line === last.line) {
      return lines[first.line].slice(first.start, last.end);
    }
    return [
      lines[first.line].slice(first.start),
      ...lines.slice(first.line + 1, last.line),
      lines[last.line].slice(0, last.end),
    ].join(' ');
  };

  return (quote: string, { from, to }: LineRange): FoundQuote | null => {
    const wanted = wordsOf(quote).map((match) => plain(match[0]));
    if (wanted.length < MIN_WORDS) return null;

    const first = words.findIndex((word) => word.line >= from);
    const after = words.findIndex((word) => word.line > to);
    const at =
      (first < 0
        ? null
        : search(wanted, first, after < 0 ? words.length : after)) ??
      search(wanted, 0, words.length);
    if (at === null) return null;

    return {
      line: words[at].line,
      text: textBetween(words[at], words[at + wanted.length - 1]),
    };
  };
}
