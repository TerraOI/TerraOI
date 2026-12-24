/**
 * Does a case repeat a document's own sentence? (ADR-0018 §5)
 *
 * Approved cases may become committed files, and those hold no text copied from a document
 * (eval-case-format.md §4). Twelve words in a row is the limit, one more than FAQ-0019 lets a quotation
 * have. It is a backstop, not proof: a paraphrase passes, and so does text in a script that puts no spaces
 * between words, where a whole phrase counts as one word.
 */
export const SHARED_WORD_LIMIT = 12;

/**
 * Case, punctuation, line breaks and typographic variants do not make copied text different. A word
 * hyphenated across a line end is one word.
 */
function wordsOf(text: string): string[] {
  const plain = text
    .normalize("NFKC")
    .replace(/(?<=[\p{L}\p{M}])[-\u2010\u00AD](\s+)(?=\p{L})/gu, (all, gap: string) =>
      /[\n\r\u2028\u2029]/.test(gap) ? "" : all,
    )
    .replace(/[\u00AD\u200B\u200C\u200D\u2060\uFEFF]/g, "")
    .replaceAll("\u2019", "'")
    .toLowerCase();
  return plain.match(/[\p{L}\p{M}\p{N}]+(?:'[\p{L}\p{M}\p{N}]+)*/gu) ?? [];
}

function runsOf(words: readonly string[]): string[] {
  const runs: string[] = [];
  for (let i = 0; i + SHARED_WORD_LIMIT <= words.length; i += 1) {
    runs.push(words.slice(i, i + SHARED_WORD_LIMIT).join(""));
  }
  return runs;
}

/**
 * Does `words` hold one of these runs, from the start of a word to the end of one? The spaces are left out
 * of the comparison, because "pre-flight" may be one word on one side and two on the other.
 */
function holdsRun(words: readonly string[], runs: ReadonlySet<string>): boolean {
  return words.some((_, start) => {
    let joined = "";
    for (const word of words.slice(start, start + 2 * SHARED_WORD_LIMIT)) {
      joined += word;
      if (runs.has(joined)) return true;
    }
    return false;
  });
}

/** True when any one case text shares at least `SHARED_WORD_LIMIT` words in a row with any one passage. */
export function sharesPassageText(caseTexts: readonly string[], passages: readonly string[]): boolean {
  const cases = caseTexts.map(wordsOf);
  const sources = passages.map(wordsOf);
  // Both ways, so that either side's own count of twelve is enough.
  const holds = (texts: string[][], others: string[][]) => {
    const runs = new Set(others.flatMap(runsOf));
    return runs.size > 0 && texts.some((words) => holdsRun(words, runs));
  };
  return holds(cases, sources) || holds(sources, cases);
}
