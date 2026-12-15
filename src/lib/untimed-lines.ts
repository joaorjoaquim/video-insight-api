const MAX_LINE = 200;

/**
 * Lines for a transcript whose provider gave no times. The time stays empty: one worked out from the length of the
 * text would send people to the wrong second.
 */
export function untimedLines(
  text: string
): Array<{ time: string; text: string }> {
  const sentences = text.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [];
  return sentences
    .flatMap((sentence) => wrap(sentence.trim()))
    .filter(Boolean)
    .map((line) => ({ time: '', text: line }));
}

// Captions often come without punctuation, so a "sentence" may be the whole video.
function wrap(sentence: string): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of sentence.split(/\s+/)) {
    if (line && line.length + 1 + word.length > MAX_LINE) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  return [...lines, line];
}
