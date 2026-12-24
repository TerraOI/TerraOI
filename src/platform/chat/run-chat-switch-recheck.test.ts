import { describe, expect, it, vi } from "vitest";

import { ChatRequest } from "@/contracts/chat";
import { ServiceKey } from "@/contracts/keys";
import { createInMemoryRunAuditStore, type RunDeliveryOutcome } from "@/platform/audit/run-audit";
import { answered, failed, fakeAdapter } from "@/platform/gateway/gateway-fixtures";
import { createProviderSwitchReader, type ProviderSwitchReader } from "@/platform/gateway/provider-switch";

import {
  CHUNK_ONE,
  CONVERSATION_ID,
  ORG_COMPANY1,
  PROVISIONAL_VERSION,
  RecordingStore,
  SOURCE_VERSION_PUBLIC,
  composeCandidate,
  contextFor,
  gatewayBundle,
  packOf,
  provisionalReleases,
  searchReturning,
} from "./chat-fixtures";
import type { ChatFrame } from "./envelope";
import { RECHECK_TIMEOUT_MS, prepareChat, streamChat, type ChatRunDeps } from "./run-chat";

/**
 * T-304 box 6 (#811): an expert or a provider switched off after the run's last model call withholds
 * the answer. Pass 2 is wired as in `run-chat-pass2-audit.test.ts`, so there is a verifier to switch off.
 */
vi.mock("@/platform/agents/compose", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/agents/compose")>();
  const { withDefaultSemanticVerifier } = await import("@/platform/agents/compose-deps");
  const composeAnswer: typeof actual.composeAnswer = (input, deps) =>
    actual.composeAnswer(
      input,
      withDefaultSemanticVerifier(deps, {
        context: input.context,
        runId: input.runId,
        conversationId: input.conversationId,
        verifyChain: input.expert.modelChains.verify,
        minVerifierTier: input.expert.minVerifierTier,
        maxOutputUnits: input.expert.limits.maxOutputTokens,
        callTimeoutMs: input.expert.limits.stageDeadlineMs,
        stageDeadlineMs: input.expert.limits.stageDeadlineMs,
        runAuditMeta: input.runAuditMeta,
      }),
    );
  return { ...actual, composeAnswer };
});

const KEY = "gpr-field-officer";
const CHUNK_TEXT = "Synthetic site note: grid four of the sample site was surveyed twice.";
const CANDIDATE = composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC);
const verdict = (status: "supported" | "unsupported") =>
  JSON.stringify({ verdicts: [{ claimId: "claim-1", status }], summary: { status } });

type LoadRelease = NonNullable<ChatRunDeps["loadRelease"]>;
type Scripts = NonNullable<Parameters<typeof gatewayBundle>[0]>;

const supported = (): Scripts => ({
  local_box: fakeAdapter("local_box", [answered(CANDIDATE, "open-weights-alpha")]),
  claude: fakeAdapter("claude", [answered(verdict("supported"), "hosted-gamma")]),
});

interface Options {
  scripts?: Scripts;
  /** Every model call this run makes; a delivery-time read is one made after the last of them. */
  modelCalls?: number;
  noEvidence?: boolean;
  /** Replaces the switch read made at delivery. */
  switchesAtDelivery?: ProviderSwitchReader["states"];
  /** Replaces the release read made at delivery; the read that starts the turn is always real. */
  releaseAtDelivery?: LoadRelease;
  deps?: Partial<ChatRunDeps>;
  /** Changes the ports after the turn was prepared. */
  atDelivery?: Partial<ChatRunDeps>;
}

async function turn(options: Options = {}) {
  const store = new RecordingStore();
  const frames: ChatFrame[] = [];
  const audit = createInMemoryRunAuditStore();
  const outcomes: RunDeliveryOutcome[] = [];
  const recordOutcome = audit.recordOutcome.bind(audit);
  audit.recordOutcome = async (organisationId, runId, outcome) => {
    outcomes.push(outcome);
    return recordOutcome(organisationId, runId, outcome);
  };

  const gateway = gatewayBundle(options.scripts ?? supported(), audit);
  const modelCalls = options.modelCalls ?? 2;
  const afterLastCall = () => gateway.adapterCalls() >= modelCalls;
  const switchReads: string[][] = [];
  const on = gateway.bundle.providerSwitches;
  gateway.bundle.providerSwitches = {
    states: async (keys) => {
      if (!afterLastCall()) return on.states(keys);
      switchReads.push([...keys].sort());
      return (options.switchesAtDelivery ?? on.states)(keys);
    },
  };

  const releases = provisionalReleases();
  let loads = 0;
  const loadRelease: LoadRelease = async (context, grant) => {
    loads += 1;
    return loads > 1 && options.releaseAtDelivery !== undefined
      ? options.releaseAtDelivery(context, grant)
      : releases.loadRelease(context, grant);
  };

  const input = {
    context: contextFor(),
    request: ChatRequest.parse({
      conversationId: CONVERSATION_ID,
      clientMessageId: "cm-0001",
      idempotencyKey: "idem-0001",
      expertKey: KEY,
      message: { text: "Was grid four surveyed twice?" },
    }),
  };
  const deps: ChatRunDeps = {
    store,
    recheck: async () => ({ policyRevision: 1, tenantOn: true }),
    search: searchReturning(
      options.noEvidence
        ? { packs: [], corpusGenerations: [], diagnostics: "no_accessible_evidence", mode: "hybrid" }
        : {
            packs: [packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, "internal")],
            corpusGenerations: [1],
            diagnostics: "ok",
            mode: "hybrid",
          },
    ),
    gateway: gateway.bundle,
    emit: (frame) => frames.push(frame),
    grants: async () => [
      { expertKey: KEY, expertVersion: PROVISIONAL_VERSION, serviceKey: ServiceKey.parse("uav-compliance"), projectIds: [] },
    ],
    loadRelease,
    ...options.deps,
  };
  const preparation = await prepareChat(input, deps);
  if (!preparation.ok) throw new Error("the turn should prepare");
  const outcome = await streamChat(input, preparation.prepared, { ...deps, ...options.atDelivery });
  return { outcome, store, frames, audit, outcomes, switchReads, releases, loads: () => loads, modelCalls: gateway.adapterCalls };
}

function expectWithheld(run: Awaited<ReturnType<typeof turn>>, status: "unavailable" | "refused" = "unavailable") {
  expect(run.outcome).toMatchObject({ kind: "delivered", status, persisted: false });
  expect(run.store.completed).toEqual([]);
  expect(run.frames.at(-1)).toMatchObject({ kind: "answer", persisted: false, answer: { status, claims: [] } });
  expect(JSON.stringify(run.frames)).not.toContain(CHUNK_TEXT);
  expect(run.audit.commits()).toEqual([expect.objectContaining({ answerStatus: status, refusalMarker: "permission_denied" })]);
  expect(run.outcomes).toEqual(["withheld"]);
}

function expectDelivered(run: Awaited<ReturnType<typeof turn>>) {
  expect(run.outcome).toMatchObject({ kind: "delivered", status: "answered", persisted: true });
  expect(run.store.completed).toHaveLength(1);
  expect(run.outcomes).toEqual(["delivered"]);
}

const switchedOff =
  (...off: string[]): ProviderSwitchReader["states"] =>
  async (keys) =>
    new Map(keys.map((key) => [key, off.includes(key) ? "off" : "on"]));

const noRelease: LoadRelease = async (_context, grant) => ({ ok: false, reason: "not_authorized", expertKey: grant.expertKey });
const never = () => new Promise<never>(() => undefined);

describe("a switch flipped after the last model call (T-304 box 6, #811)", () => {
  it("control: nothing flipped, so the same release and both providers are read once and the answer is delivered", async () => {
    const run = await turn();
    expectDelivered(run);
    expect(run.modelCalls()).toBe(2);
    expect(run.switchReads).toEqual([["claude", "local_box"]]);
    // The same version, never "the newest": a newer one published mid-run changes nothing here.
    expect(run.releases.loads).toEqual([
      [ORG_COMPANY1, KEY, PROVISIONAL_VERSION],
      [ORG_COMPANY1, KEY, PROVISIONAL_VERSION],
    ]);
  });

  it("the expert switched off (no release row) withholds", async () => {
    expectWithheld(await turn({ releaseAtDelivery: noRelease }));
  });

  it.each(["local_box", "claude"])("a provider that answered switched off withholds: %s (compose, then verify)", async (key) => {
    expectWithheld(await turn({ switchesAtDelivery: switchedOff(key) }));
  });

  it("a provider that was tried but did not answer is not read, and does not withhold", async () => {
    const run = await turn({
      scripts: {
        local_box: fakeAdapter("local_box", [failed("server_error")]),
        workers_ai: fakeAdapter("workers_ai", [answered(CANDIDATE, "hosted-beta")]),
        claude: fakeAdapter("claude", [answered(verdict("supported"), "hosted-gamma")]),
      },
      modelCalls: 3,
      switchesAtDelivery: switchedOff("local_box"),
    });
    expectDelivered(run);
    expect(run.switchReads).toEqual([["claude", "workers_ai"]]);
  });

  it("a composer whose first answer the verifier dropped still answered a call, so it counts", async () => {
    const run = await turn({
      scripts: {
        local_box: fakeAdapter("local_box", [answered(CANDIDATE, "open-weights-alpha")]),
        workers_ai: fakeAdapter("workers_ai", [answered(CANDIDATE, "hosted-beta")]),
        claude: fakeAdapter("claude", [
          answered(verdict("unsupported"), "hosted-gamma"),
          answered(verdict("supported"), "hosted-gamma"),
        ]),
      },
      modelCalls: 4,
      switchesAtDelivery: switchedOff("local_box"),
    });
    expect(run.modelCalls()).toBe(4);
    expect(run.switchReads).toEqual([["claude", "local_box", "workers_ai"]]);
    expectWithheld(run);
  });
});

describe("a switch that cannot be read withholds (fail closed)", () => {
  const throws = async (): Promise<never> => {
    throw new Error("synthetic outage");
  };

  it("the provider switches fail to read", async () => {
    expectWithheld(await turn({ switchesAtDelivery: throws }));
  });

  it("the provider switch answer leaves out a provider", async () => {
    expectWithheld(await turn({ switchesAtDelivery: async () => new Map([["local_box", "on"]]) as never }));
  });

  it("the provider switch port has no CONFIG_DB behind it", async () => {
    expectWithheld(await turn({ switchesAtDelivery: createProviderSwitchReader({ binding: null }).states }));
  });

  it("the release fails to read", async () => {
    expectWithheld(await turn({ releaseAtDelivery: throws }));
  });

  it("the release port is missing by the time the answer is delivered", async () => {
    expectWithheld(await turn({ atDelivery: { loadRelease: null } }));
  });

  it.each([
    ["the provider switches", { switchesAtDelivery: never }],
    ["the release", { releaseAtDelivery: never }],
    ["the tenant check", { deps: { recheck: never } }],
  ] as const)("no answer within the limit: %s", async (_label, options: Options) => {
    expectWithheld(await turn({ ...options, deps: { ...options.deps, recheckTimeoutMs: 20 } }));
  });

  it("all three reads run at the same time, inside one limit of five seconds", async () => {
    expect(RECHECK_TIMEOUT_MS).toBe(5_000);
    // Each read answers only once all three have started, so reads made one after another never would.
    let release: () => void = () => undefined;
    const allStarted = new Promise<void>((resolve) => (release = resolve));
    let started = 0;
    const start = async () => {
      started += 1;
      if (started === 3) release();
      await allStarted;
    };
    const { loadRelease } = provisionalReleases();
    expectDelivered(
      await turn({
        switchesAtDelivery: async (keys) => start().then(() => switchedOff()(keys)),
        releaseAtDelivery: async (context, grant) => start().then(() => loadRelease(context, grant)),
        deps: { recheck: async () => start().then(() => ({ policyRevision: 1, tenantOn: true })), recheckTimeoutMs: 1_000 },
      }),
    );
  });

  it("a policy revision bump is still told apart when a switch read fails as well", async () => {
    const run = await turn({
      switchesAtDelivery: throws,
      deps: { recheck: async () => ({ policyRevision: 2, tenantOn: true }) },
    });
    expectWithheld(run, "refused");
    expect(run.audit.commits()).toEqual([expect.objectContaining({ policyRevisionDelivered: 2 })]);
  });
});

describe("an answer with no claims skips both reads", () => {
  it("a no-evidence refusal is delivered with the expert and every provider switched off", async () => {
    const run = await turn({
      noEvidence: true,
      modelCalls: 0,
      releaseAtDelivery: noRelease,
      switchesAtDelivery: switchedOff("local_box", "claude"),
    });
    expect(run.outcome).toMatchObject({ kind: "delivered", status: "refused", persisted: true });
    expect(run.outcomes).toEqual(["delivered"]);
    expect(run.loads()).toBe(1);
    expect(run.switchReads).toEqual([]);
  });

  it("a refusal after the verifier dropped every claim is delivered without the reads", async () => {
    const run = await turn({
      scripts: {
        local_box: fakeAdapter("local_box", [answered(CANDIDATE, "open-weights-alpha")]),
        claude: fakeAdapter("claude", [answered(verdict("unsupported"), "hosted-gamma"), failed("server_error")]),
      },
      // The compose retry goes to Claude, which fails.
      modelCalls: 3,
      releaseAtDelivery: noRelease,
      switchesAtDelivery: switchedOff("local_box", "claude"),
    });
    expect(run.modelCalls()).toBe(3);
    expect(run.outcome).toMatchObject({ kind: "delivered", status: "refused", persisted: true });
    expect(run.loads()).toBe(1);
    expect(run.switchReads).toEqual([]);
  });
});
