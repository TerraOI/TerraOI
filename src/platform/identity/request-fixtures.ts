/**
 * Test only: the same request, but its body breaks off after every byte of it has arrived, as a client
 * abort or a reset connection does. A handler that carried on with what it had read would find a whole,
 * valid body.
 */
export async function brokenOff(request: Request): Promise<Request> {
  const sent = new Uint8Array(await request.clone().arrayBuffer());
  const body = new ReadableStream<Uint8Array>(
    {
      start: (controller) => controller.enqueue(sent),
      pull: (controller) => controller.error(new Error("connection reset")),
    },
    { highWaterMark: 0 },
  );
  return new Request(request.url, { method: request.method, headers: request.headers, body, duplex: "half" } as RequestInit);
}
