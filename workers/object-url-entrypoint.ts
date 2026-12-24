import { WorkerEntrypoint } from "cloudflare:workers";

import {
  mintObjectUrl,
  type MintObjectUrlArgs,
  type MintObjectUrlEnv,
  type MintObjectUrlEvent,
  type MintObjectUrlResult,
} from "./mint-object-url";
import { runScheduledTick, type ScheduledEnv, type ScheduledEvent } from "./scheduled";

/**
 * One JSON line per event. The cron has no caller to answer to, and the mint tells its caller only that
 * a refusal may pass (#550), so this line is the only way the cause is ever seen. Both event types are
 * closed vocabulary, counts and uuids: nothing here can write a URL, a credential or document words.
 */
function logEvent(event: ScheduledEvent | MintObjectUrlEvent): void {
  console.log(JSON.stringify(event));
}

/**
 * Named RPC entrypoint for the app Worker's service binding (#170 / ADR-0011).
 * Publishes no HTTP route: `workers/wrangler.jsonc` sets `workers_dev: false` and
 * declares no `routes`. The only caller is the app Worker via `OBJECT_URL_MINT`.
 */
export class ObjectUrlMint extends WorkerEntrypoint<MintObjectUrlEnv> {
  async mintObjectUrl(args: MintObjectUrlArgs): Promise<MintObjectUrlResult> {
    return mintObjectUrl(args, this.env, { log: logEvent });
  }
}

type ExtractionEnv = MintObjectUrlEnv & ScheduledEnv;

/**
 * Default export: no public HTTP; cron drives outbox dispatch then pull (#170 / #99).
 * Pull uses `resolveCloudExtractor()` → T-212 cloud extractor; outbox dispatch runs whenever
 * JOB_DB + TOI_WORKER_TOKEN are bound.
 */
export default class ExtractionWorker extends WorkerEntrypoint<ExtractionEnv> {
  fetch(): Response {
    return new Response("not found", { status: 404 });
  }

  async scheduled(): Promise<void> {
    await runScheduledTick(this.env, { log: logEvent });
  }
}
