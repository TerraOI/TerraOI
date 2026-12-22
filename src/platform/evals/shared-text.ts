/**
 * Does a case repeat a document's own sentence? (ADR-0018 §5)
 *
 * Approved cases may become committed files, and those hold no text copied from a document
 * (eval-case-format.md §4). Twelve words in a row is the limit, one more than FAQ-0019 lets a quotation
 * have. It is a backstop, not proof: a paraphrase passes, and so does text in a script that puts no spaces
 * between words, where a whole phrase counts as one word.
 */
export const SHARED_WORD_LIMIT = 12;

/** Case, punctuation, line breaks and typographic variants do not make copied text different. */
function wordsOf(text: string): string[] {
  const plain = text
    .normalize("NFKC")
    .replace(/[\u00AD\u200B\u200C\u200D\u2060\uFEFF]/g, "")
    .replaceAll("\u2019", "'")
    .toLowerCase();
  return plain.match(/[\p{L}\p{M}\p{N}]+(?:'[\p{L}\p{M}\p{N}]+)*/gu) ?? [];
}

function runsOf(words: readonly string[]): string[] {
  const runs: string[] = [];
  for (let i = 0; i + SHARED_WORD_LIMIT <= words.length; i += 1) {
    runs.push(words.slice(i, i + SHARED_WORD_LIMIT).join(" "));
  }
  return runs;
}

/** True when any one case text shares at least `SHARED_WORD_LIMIT` words in a row with any one passage. */
export function sharesPassageText(caseTexts: readonly string[], passages: readonly string[]): boolean {
  const copied = new Set(passages.flatMap((passage) => runsOf(wordsOf(passage))));
  return copied.size > 0 && caseTexts.some((text) => runsOf(wordsOf(text)).some((run) => copied.has(run)));
}
