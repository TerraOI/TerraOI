import { deflateRawSync, deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inflateBounded } from "./pdf-format";

// Memory shape of `inflateBounded` (128 MB isolates): no second full-size copy of the output. A
// stand-in `DecompressionStream` hands out chunks the test controls, so what the function keeps
// hold of is observable.

/** A `DecompressionStream` whose output is `chunks`; each chunk is zeroed once the next is asked for. */
function fakeDecompression(chunks: Uint8Array[], options: { reuse?: boolean } = {}) {
  return class {
    readonly writable = new WritableStream<Uint8Array>();
    readonly readable: ReadableStream<Uint8Array>;
    constructor() {
      let at = 0;
      this.readable = new ReadableStream<Uint8Array>({
        pull(controller) {
          // A producer that reuses its output buffer: a reader that keeps the chunk itself, rather
          // than copying it out, sees zeros later.
          if (options.reuse && at > 0) chunks[at - 1]!.fill(0);
          if (at < chunks.length) controller.enqueue(chunks[at++]!);
          else controller.close();
        },
      });
    }
  };
}

/** Runs `run` with `Uint8Array` swapped for a subclass that records the largest length allocated. */
async function largestAllocation<T>(run: () => Promise<T>): Promise<{ result: T; bytes: number }> {
  let bytes = 0;
  class Tracked extends Uint8Array {
    // Every constructor form (a length, an array, a buffer view) goes through; only lengths count.
    constructor(...args: unknown[]) {
      super(...(args as [ArrayBuffer, number, number]));
      if (typeof args[0] === "number") bytes = Math.max(bytes, args[0]);
    }
  }
  vi.stubGlobal("Uint8Array", Tracked);
  try {
    const result = await run();
    return { result, bytes };
  } finally {
    vi.stubGlobal("Uint8Array", Object.getPrototypeOf(Tracked) as typeof Uint8Array);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("inflateBounded memory", () => {
  it("returns a single output chunk as is, without copying it", async () => {
    const only = new Uint8Array(64).fill(7);
    vi.stubGlobal("DecompressionStream", fakeDecompression([only]));
    const result = await inflateBounded(new Uint8Array(1), 1_000);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.data).toBe(only);
  });

  it("with a size hint, copies each chunk into one buffer as it arrives instead of holding them all", async () => {
    const chunks = [new Uint8Array(4).fill(1), new Uint8Array(4).fill(2), new Uint8Array(4).fill(3)];
    vi.stubGlobal("DecompressionStream", fakeDecompression(chunks, { reuse: true }));
    const result = await inflateBounded(new Uint8Array(1), 1_000, "deflate-raw", 12);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect([...result.data]).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
    // The one buffer is the hint's: exact, nothing trimmed, nothing over.
    expect(result.data.buffer.byteLength).toBe(12);
  });

  it("with a size hint the output falls short of, returns exactly the output and no slack", async () => {
    const chunks = [new Uint8Array(3).fill(5), new Uint8Array(2).fill(6)];
    vi.stubGlobal("DecompressionStream", fakeDecompression(chunks, { reuse: true }));
    const result = await inflateBounded(new Uint8Array(1), 1_000, "deflate-raw", 100);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect([...result.data]).toEqual([5, 5, 5, 6, 6]);
    // Kept data owns only its bytes: the 100-byte hint buffer is not retained behind a view.
    expect(result.data.buffer.byteLength).toBe(5);
  });

  it("does not allocate a declared size the output has not earned (a ZIP entry that lies big)", async () => {
    // A ZIP entry can declare 4 GiB and inflate to one byte; the hint is then the whole budget.
    // Repeated over many entries, an up-front hint buffer would be 64 MiB allocated per byte charged.
    vi.stubGlobal("DecompressionStream", fakeDecompression([new Uint8Array([9])], { reuse: true }));
    const budget = 64 * 1024 * 1024;
    const largest = await largestAllocation(() => inflateBounded(new Uint8Array(1), budget, "deflate-raw", budget));
    expect(largest.result.ok).toBe(true);
    if (!largest.result.ok) throw new Error("unreachable");
    expect([...largest.result.data]).toEqual([9]);
    expect(largest.bytes).toBeLessThan(1024 * 1024);
  });

  it("allocates the hint once the output has earned it, and returns the output whole", async () => {
    const piece = 512 * 1024;
    const chunks = [1, 2, 3].map((v) => new Uint8Array(piece).fill(v));
    vi.stubGlobal("DecompressionStream", fakeDecompression(chunks, { reuse: true }));
    const hint = 4 * 1024 * 1024;
    const largest = await largestAllocation(() => inflateBounded(new Uint8Array(1), hint, "deflate-raw", hint));
    expect(largest.result.ok).toBe(true);
    if (!largest.result.ok) throw new Error("unreachable");
    expect(largest.result.data.byteLength).toBe(3 * piece);
    expect([largest.result.data[0], largest.result.data[piece], largest.result.data[2 * piece]]).toEqual([1, 2, 3]);
    expect(largest.result.data.buffer.byteLength).toBe(3 * piece);
    // Past the threshold the hint's one buffer is used, not a doubling chain.
    expect(largest.bytes).toBe(hint);
  });

  it("with a size hint the output overruns but the budget allows, still returns all of it", async () => {
    const chunks = [new Uint8Array(4).fill(1), new Uint8Array(4).fill(2)];
    vi.stubGlobal("DecompressionStream", fakeDecompression(chunks, { reuse: true }));
    const result = await inflateBounded(new Uint8Array(1), 1_000, "deflate-raw", 6);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect([...result.data]).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
  });
});

describe("inflateBounded outcomes with a size hint (real zlib)", () => {
  const text = new TextEncoder().encode("A".repeat(50_000) + "B".repeat(50_000));

  it("inflates to the same bytes with or without a hint, whatever the hint", async () => {
    const raw = new Uint8Array(deflateRawSync(text));
    const plain = await inflateBounded(raw, 200_000, "deflate-raw");
    for (const hint of [text.length, text.length + 1, 1, 200_000]) {
      const hinted = await inflateBounded(raw, 200_000, "deflate-raw", hint);
      expect(hinted).toEqual(plain);
    }
    const zlib = new Uint8Array(deflateSync(text));
    expect(await inflateBounded(zlib, 200_000, "deflate", text.length)).toEqual(await inflateBounded(zlib, 200_000));
  });

  it("is over budget exactly where it was: the hint never widens or narrows the cap", async () => {
    const raw = new Uint8Array(deflateRawSync(text));
    expect(await inflateBounded(raw, text.length - 1, "deflate-raw", text.length - 1)).toEqual({ ok: false, reason: "budget" });
    expect(await inflateBounded(raw, text.length - 1, "deflate-raw", 10 * text.length)).toEqual({ ok: false, reason: "budget" });
    expect((await inflateBounded(raw, text.length, "deflate-raw", text.length)).ok).toBe(true);
    expect(await inflateBounded(raw, 0, "deflate-raw", 10)).toEqual({ ok: false, reason: "budget" });
  });

  it("is corrupt where it was", async () => {
    const junk = Uint8Array.of(0xff, 0xff, 0xff, 0xff);
    expect(await inflateBounded(junk, 1_000, "deflate", 100)).toEqual(await inflateBounded(junk, 1_000));
    expect(await inflateBounded(junk, 1_000, "deflate", 100)).toEqual({ ok: false, reason: "corrupt" });
  });
});
