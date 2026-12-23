# workers/

The extraction deployment: Cloudflare Workers that run ingestion jobs in the cloud. Owner: Lane 2. The whole folder is protected (supervisor approval on the final head).

`wrangler.jsonc` here defines the `terraoi-extraction` Worker (staging: `terraoi-extraction-staging`), separate from the app Worker in the root `wrangler.jsonc`. It runs on a one-minute cron and serves one named RPC entrypoint to the app Worker.

| File | Role |
|---|---|
| `scheduled.ts` | Cron entry: outbox dispatch, then the extract, index and publish pulls, each bounded per invocation |
| `ocr-pull.ts` | Cloud executor for `cloud_worker` extraction jobs (plan §7.2, §13) |
| `cloud-extractor.ts` | The cloud extractor port over the pure extractors; sends images and weak PDF text to the local box |
| `index-pull.ts` | Index stage: lease, chunk, embed, write chunks |
| `index-embed.ts` | The index stage's embed port: chooses the organization's pinned index under the lease, then calls the gateway's embedder |
| `publish-pull.ts` | Publish stage: lease and call `job_api.publish_version_v1` (review rules stay in SQL, T-213) |
| `job-db.ts`, `job-adapters.ts`, `job-api-http.ts` | The `toi_job_api` port over the `JOB_DB` Hyperdrive binding, and the box-facing handlers behind `src/app/api/jobs/` ([FAQ-0005](../docs/FAQ.md)) |
| `object-url-entrypoint.ts`, `mint-object-url.ts`, `object-signing.ts` | The service-binding entrypoint and the one place a private object URL is minted ([ADR-0011](../docs/decisions/0011-object-bytes-for-the-extraction-workers.md)) |

A Worker takes its tenant only from the leased job row, never from a request. `import-boundary.test.ts` checks the ADR-0011 containment: one place mints a URL, and only this deployment holds the storage-capable key.
