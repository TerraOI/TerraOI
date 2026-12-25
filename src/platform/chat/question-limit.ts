/**
 * How long a question may be (#681): counted and worded once, for the route and the screen.
 *
 * The number itself is the search module's `MAX_QUERY_CHARS`. This file does not hold a copy, and it
 * does not import it either: the question box is a client component, and that module dials the
 * database. The route reads the constant (`envelope.ts`) and the page passes it down as a prop.
 */

/** Length as search measures it: UTF-16 units of the trimmed text, which is what the route passes on. */
export function questionLength(text: string): number {
  return text.trim().length;
}

export function formatCharacters(count: number): string {
  return count.toLocaleString("en-US");
}

export function questionTooLongMessage(limit: number): string {
  return `Your question is too long. Shorten it to ${formatCharacters(limit)} characters or fewer.`;
}
