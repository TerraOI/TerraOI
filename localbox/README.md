# Local-box OCR pull worker

The tenant box runs **no inbound listener** (plan §13, F32). It polls the platform job API over the staging tunnel with a scoped worker credential, leases one `extract` job, pulls object bytes through a short-lived signed URL, runs an injected OCR extractor, and completes or aborts the lease.

## What lives here

| Path | Role |
|---|---|
| `cli.ts` | OWNER-facing entry: env → deps → one poll (`--once`) or the sleep loop |
| `cli.test.ts` | Arg parsing and unbound-env fail-closed tests (no network, no OCR) |
| `ocr-pull.ts` | Outbound HTTP client for `/api/jobs/{lease,renew,object-url,complete,abort}` |
| `ocr-pull.test.ts` | Contract tests against the JSON shapes the app Worker returns |
| `ocr-pull.engine-faults.test.ts` | What an unavailable or crashing engine (#646) or a lost lease (#676) does to the job and the loop, in a real shell |
| `object-origin.test.ts` | The configured Storage origin (#645): no start without it, and no download from any other address |
| `box-extractor.ts` | `BoxExtractorPort` — OCR engine seam (unavailable / command / test double) |
| `box-extractor.test.ts` | Engine-port unit tests (no real OCR binary; `node:child_process` is mocked) |
| `box-extractor.realshell.test.ts` | Process-group kill against a real `sh` and its grandchild (skipped on Windows) |

No secrets, connection strings, or service-role keys belong in this folder (AGENTS.md §4.6, ADR-0011).

## Owner setup (T-004 §20.8 — not committed)

1. Issue a `local_box` worker credential with `scripts/worker-credential.mjs`; store only the hash in `job_api.worker_credentials`.
2. Put the raw token in the box's password manager / env — never in this repo.
3. Point the client at the tenant staging host (e.g. `https://company1-staging.terraoi.app`) over the staging tunnel.
4. Set `TOI_OBJECT_ORIGIN` to the Supabase project's address, for example `https://<project-ref>.supabase.co`. The box downloads documents from this origin only.
   - It must be the origin of the extraction Worker's `TOI_SUPABASE_URL`, because that Worker makes the download addresses.
   - Give the scheme and host only, in lower case, with a port only if it is not the default one. One trailing slash is allowed. A path, query, fragment or user name stops the box at start.
   - It must be `https`. `http` is accepted only for `localhost`, `127.0.0.1` or `[::1]`, for a Supabase that runs on the box itself. Those three are different origins: use the one the download addresses use.
   - A well-formed but wrong address is not noticed at start. Every job then logs `object_url_refused` and uses one attempt, so stop the box and correct the setting.
5. Confirm `/api/jobs/lease` answers `found: false` when the queue is empty (401 without a Bearer; 503 when `JOB_DB` is unbound).

## OWNER OCR engine install (T-211 PR-3f)

This folder does **not** ship an OCR binary and does not add an npm OCR engine dependency. Extraction is an injected port:

- Default: `resolveBoxExtractor()` → `createCommandBoxExtractor` when `OCR_COMMAND` is set, otherwise an unavailable abort (`unsupported_document` / `ocr_command_unbound`). The CLI refuses to start without `OCR_COMMAND`, so that abort is only a second guard.
- Tests: `createFixedBoxExtractor` returns a deterministic artifact set or abort.
- Bytes stay in process memory (stdin to the child). No temp files, no service-role, no credentials in this module.

### Install (OWNER machine only)

1. Install whatever OCR/CLI tool the site trusts (Tesseract, a commercial engine, a site wrapper script, …). TerraOI does not prescribe one.
2. Set `OCR_COMMAND` to a shell command that:
   - reads **document bytes on stdin**
   - writes **JSON on stdout** — either an artifact array, or `{ "artifacts": [ … ] }` matching `ArtifactInput` (`artifactIndex`, `bodyText`, optional `locator` / `confidence` / `notes`). The site wrapper maps its engine's score onto 0..1 so that 0.6 means "a reviewer should look".
   - **leaves blank pages out.** One artifact with an empty `bodyText` fails the whole document, and three such documents in a row stop the box. Blank backs are common in two-sided scans. The `artifactIndex` values must differ but may have gaps. For a document with no text at all, print `{"ok":false,"abortReason":"quality_failed"}` and exit `0`: the job ends as `quality_failed` and does not count towards the three failures below.
   - exits with one of these codes:

     | Engine exit code | Meaning | What the box does |
     |---|---|---|
     | `0` | success, with artifacts on stdout | completes the job. Empty or unreadable output aborts it `quality_failed` instead |
     | `69` | the engine is unavailable (reserved, on every system) | no abort: logs `engine_unavailable`, stops, exits 2 |
     | `126`, `127`, off Windows only | `sh` could not execute, or could not find, the program | the same as `69` |
     | any other | this document failed | aborts the job `quality_failed` |

     A command the system cannot start at all counts as `69`. When the box stops this way, the lease expires and the job is retried, up to its attempt limit.
     On Windows, `cmd.exe` reports a missing program as exit 1, the same as a bad document. Use a wrapper script there that checks for the engine and exits `69` when it is missing.
     **A command with a pipe needs such a wrapper on every system.** The shell reports only the last program's exit code, so with `my-ocr | my-mapper` a missing `my-ocr` can end as exit `0` with empty output. The box cannot tell that from a bad document, so it cancels three jobs before the loop stops. Check for each program before the pipe runs, and exit `69` when one is missing: then no job is cancelled.
3. Keep credentials out of the command string and out of engine logs that the box might inherit. The adapter never logs stdout/stderr.

**Three failures in a row stop the loop.** A non-zero exit other than the codes above, a timeout, too much output, or exit `0` with empty or unreadable output (not JSON, no artifacts, or an artifact without text) counts as one failure. After three with no completed job between them, the box logs `engine_failing`, stops and exits 2, so a broken engine costs three jobs and not the whole queue. Only a completed job resets the count. The count lives in the running loop: separate `--once` runs do not share it.

### Limits and process handling

The default runner (`createDefaultCommandRunner` in `box-extractor.ts`) bounds every `OCR_COMMAND` run:

- **Timeout:** 600 s per document (`DEFAULT_OCR_COMMAND_TIMEOUT_MS`). The box does not renew its 900 s lease during OCR, so this limit must leave at least 120 s of it after a slow download.
- **Output cap:** 64 MiB of stdout and stderr combined (`DEFAULT_OCR_COMMAND_MAX_OUTPUT_BYTES`).
- Hitting either limit kills the run and aborts the job `quality_failed` (note `ocr_command_unavailable`). The engine's output is dropped, never logged.
- **Off Windows:** the shell is spawned detached, so it leads its own process group, and the whole group gets SIGKILL. A piped or compound `OCR_COMMAND` (`a | b`, `a & b`) cannot leave a grandchild running.
- **The trade-off:** because the group is detached, Ctrl-C in the box's terminal, or a SIGHUP when that terminal closes, reaches the box but not an OCR run in progress. The box installs no signal handler, so it exits at once, its 600 s timer goes with it, and the OCR group keeps running until it ends on its own. To stop such a run, kill the group yourself: `kill -KILL -<pgid>` (the shell's pid; `ps -o pid,pgid,command` shows it).
- **On Windows:** there are no process groups, so only the shell is killed. A grandchild the shell started can outlive it. This is a known limit; there is no tree kill.

## Run (once the token and host are in the local environment)

```bash
# From the repo root — wire env outside git (password manager / box install).
# OCR_COMMAND="my-ocr --json" \
# TOI_JOB_API_BASE_URL="https://company1-staging.terraoi.app" \
# TOI_WORKER_TOKEN="<raw worker credential>" \
# TOI_OBJECT_ORIGIN="https://<project-ref>.supabase.co" \
pnpm exec tsx localbox/cli.ts            # poll loop (DEFAULT_POLL_INTERVAL_MS)
pnpm exec tsx localbox/cli.ts --once     # one lease attempt, then exit
# optional: --poll-interval-ms 15000
```

Unbound `TOI_JOB_API_BASE_URL`, `TOI_WORKER_TOKEN`, `OCR_COMMAND` or `TOI_OBJECT_ORIGIN`, or a badly formed `TOI_OBJECT_ORIGIN`, fails closed before any socket opens (exit 1).
Stdout is JSON lines of closed `BoxEvent` shapes only — never the token, never a URL, never document words.

| Box exit code | Meaning |
|---|---|
| `0` | `--once` finished, including when its job was aborted |
| `1` | a missing or badly formed setting, a bad argument, or an unexpected failure |
| `2` | a person must act: the credential was refused, the configuration is missing, the OCR engine is unavailable, or it failed three times in a row. `--once` also exits 2 on a lost lease |

**Do not restart the box automatically after exit `2`.** The three-failure count starts again at zero with each start, so a service manager that restarts the box costs three more jobs each time. Fix the cause first, then start it by hand.

**A lost lease does not stop the loop.** A box loses its lease when a document is revoked while it is being read, or when the machine sleeps past the lease. The box sends no result for that job, waits the normal poll interval and takes the next one. A lost lease does not count towards the three failures and does not reset them.

## What the box must never hold

- Supabase service-role key (lives only on `workers/` / `terraoi-extraction`)
- Database password or Hyperdrive connection string
- Another tenant's credential
- An OCR vendor API key inside this repo (OWNER env / password manager only)
