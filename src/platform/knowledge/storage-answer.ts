/** Storage's own error bodies are a few hundred bytes. */
const MAX_ERROR_BODY_BYTES = 10_000;

/**
 * Whether a refused Storage call says that the object does not exist.
 *
 * Supabase Storage answers most errors with HTTP 400 and puts the real status in the JSON body
 * (`{ "statusCode": "404", "code": "NoSuchKey", "error": "not_found" }`), so the HTTP status alone makes a
 * missing file look like an outage. Only the missing object counts: a wrong bucket name is a 404 in the
 * body too, and it must not end every document that is waiting.
 *
 * It reads or cancels the body, and nothing from it leaves this function.
 */
export async function saysObjectMissing(response: Response): Promise<boolean> {
  if (response.status !== 400) {
    void response.body?.cancel().catch(() => undefined);
    return response.status === 404;
  }
  try {
    const answer: unknown = JSON.parse(await readUpTo(response, MAX_ERROR_BODY_BYTES));
    if (typeof answer !== "object" || answer === null) return false;
    const { statusCode, code, error } = answer as Record<string, unknown>;
    // Storage versions before the `code` field have `error` only.
    return String(statusCode) === "404" && (code === "NoSuchKey" || (code === undefined && error === "not_found"));
  } catch {
    return false;
  }
}

async function readUpTo(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => undefined);
      return "";
    }
    text += decoder.decode(value, { stream: true });
  }
}
