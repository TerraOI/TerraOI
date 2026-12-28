import { describe, expect, it } from "vitest";

import { ChatRequest } from "@/contracts/chat";
import type { DataClass } from "@/contracts/data-class";
import { ServiceKey } from "@/contracts/keys";
import { createInMemoryRunAuditStore } from "@/platform/audit/run-audit";
import { answered, failed, fakeAdapter } from "@/platform/gateway/gateway-fixtures";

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
import { runChat } from "./run-chat";
import { chatRunRecord } from "./run-log";
import type { ConversationHistory, StoredMessage, StoreResult } from "./store";

/** T-216 (F30; #616 and #681 rulings): a follow-up is searched as a full question, and answered as asked. */
const KEY = "gpr-field-officer";
const FOLLOW_UP = "and the 120 m one?";
const FIRST = "What is the survey line clearance for the short baseline?";
const REWRITE = "survey line clearance for the 120 m baseline";
const CHUNK_TEXT = "Synthetic site note: grid four of the sample site was surveyed twice.";
const VERDICT = JSON.stringify({ verdicts: [{ claimId: "claim-1", status: "supported" }], summary: { status: "supported" } });
/** The id `RecordingStore.appendUserMessage` hands back. */
const THIS_QUESTION = "4a010000-0000-4000-8000-000000000001";

const id = (n: number) => `4a01000${n}-0000-4000-8000-0000000000ff`;
const base = { createdAt: "2026-12-28 09:00:00+00", runId: null, run: null };
const user = (seq: number, bodyText: string, dataClass: DataClass = "internal"): StoredMessage => ({ ...base, id: id(seq), seq, dataClass, role: "user", bodyText });
const reply = (seq: number, bodyText: string | null, dataClass: DataClass = "internal"): StoredMessage => ({ ...base, id: id(seq), seq, dataClass, role: "assistant", bodyText });
const asked = (seq: number): StoredMessage => ({ ...user(seq, FOLLOW_UP), id: THIS_QUESTION });

function historyOf(messages: StoredMessage[]): StoreResult<ConversationHistory> {
  const at = "2026-12-28 09:00:00+00";
  return { ok: true, value: { conversation: { id: CONVERSATION_ID, expertKey: KEY, projectId: null, status: "open", createdAt: at, lastActivityAt: at }, messages } };
}

type Scripts = NonNullable<Parameters<typeof gatewayBundle>[0]>;
const box = (rewrite: Parameters<typeof fakeAdapter>[1][number] = answered(REWRITE, "open-weights-alpha")) =>
  fakeAdapter("local_box", [rewrite, answered(composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC), "open-weights-alpha")]);
const TURNS = [user(1, FIRST), reply(2, "The short baseline uses 60 m."), asked(3)];

async function turn(options: { loaded?: StoreResult<unknown>; scripts?: Scripts; found?: boolean; healthThrows?: boolean } = {}) {
  const store = new RecordingStore();
  store.answers.loadConversation = options.loaded ?? historyOf(TURNS);
  const audit = createInMemoryRunAuditStore();
  const local = box();
  const scripts = options.scripts ?? { local_box: local, claude: fakeAdapter("claude", [answered(VERDICT, "hosted-gamma")]) };
  const { bundle } = gatewayBundle(scripts, audit);
  if (options.healthThrows === true) {
    bundle.health = new Proxy(bundle.health, {
      get() {
        throw new Error("synthetic health fault");
      },
    });
  }
  const search = searchReturning(
    options.found === false ? {} : { packs: [packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, "internal")], corpusGenerations: [1], diagnostics: "ok", mode: "hybrid" },
  );
  const outcome = await runChat(
    {
      context: contextFor(),
      request: ChatRequest.parse({ conversationId: CONVERSATION_ID, clientMessageId: "cm-0002", idempotencyKey: "idem-0002", expertKey: KEY, message: { text: FOLLOW_UP } }),
    },
    {
      store,
      search,
      gateway: bundle,
      emit: () => undefined,
      grants: async () => [{ expertKey: KEY, expertVersion: PROVISIONAL_VERSION, serviceKey: ServiceKey.parse("uav-compliance"), projectIds: [] }],
      loadRelease: provisionalReleases().loadRelease,
      recheck: async () => ({ policyRevision: 1, tenantOn: true }),
    },
  );
  const searched = search.searches as { question: string; searchedQuery?: string }[];
  return { outcome, searched, local, audit, store };
}

const promptOf = (call: { messages: readonly { text: string }[] } | undefined) => (call?.messages ?? []).map((message) => message.text).join("\n");
const storedText = ({ store }: Awaited<ReturnType<typeof turn>>) => {
  const completion = store.calls.find((call) => call.name === "completeRun");
  return (completion?.input as { searchText: unknown }).searchText;
};
const rewriteOf = (outcome: Awaited<ReturnType<typeof turn>>["outcome"]) => (outcome.kind === "delivered" ? outcome.searchRewrite : outcome.kind);

describe("a follow-up question in chat (T-216)", () => {
  it("searches the rewritten question, and composes from the one that was asked", async () => {
    const { outcome, searched, local, store } = await turn();
    expect(searched).toEqual([expect.objectContaining({ question: FOLLOW_UP, searchedQuery: REWRITE })]);
    expect(local.calls.map((call) => call.task)).toEqual(["condense", "compose"]);
    expect(promptOf(local.calls[0])).toContain(FIRST);
    expect(promptOf(local.calls[1])).toContain(FOLLOW_UP);
    expect(promptOf(local.calls[1])).not.toContain(REWRITE);
    expect(outcome).toMatchObject({ kind: "delivered", status: "answered", searchRewrite: "condensed" });
    expect(store.calls.filter((call) => call.name === "loadConversation")).toEqual([{ name: "loadConversation", input: { conversationId: CONVERSATION_ID } }]);
  });

  it("asks no model to rewrite the first question of a conversation", async () => {
    const local = fakeAdapter("local_box", [answered(composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC), "open-weights-alpha")]);
    const { outcome, searched } = await turn({ loaded: historyOf([asked(1)]), scripts: { local_box: local, claude: fakeAdapter("claude", [answered(VERDICT, "hosted-gamma")]) } });
    expect(local.calls.map((call) => call.task)).toEqual(["compose"]);
    expect(searched[0]).not.toHaveProperty("searchedQuery");
    expect(rewriteOf(outcome)).toBeUndefined();
  });

  it("uses only the six turns before this question, and no withheld answer", async () => {
    const many = [1, 3, 5, 7].flatMap((seq) => [user(seq, `Question ${seq}.`), reply(seq + 1, seq === 7 ? null : `Reply ${seq + 1}.`)]);
    const { local } = await turn({ loaded: historyOf([...many, asked(9), user(10, "A LATER QUESTION")]) });
    const prompt = promptOf(local.calls[0]);
    for (const text of ["Reply 2.", "Question 3.", "Reply 4.", "Question 5.", "Reply 6.", "Question 7."]) expect(prompt).toContain(text);
    expect(prompt).not.toContain("Question 1.");
    expect(prompt).not.toContain("A LATER QUESTION");
    expect(prompt.split(FOLLOW_UP)).toHaveLength(2);
  });

  it("sends a restricted earlier answer to no provider that is not cleared for it, and still searches", async () => {
    const local = failingBox();
    const workers = fakeAdapter("workers_ai", [answered(REWRITE, "hosted-beta")]);
    const { searched, outcome } = await turn({ loaded: historyOf([user(1, FIRST), reply(2, "RESTRICTED REPLY", "restricted"), asked(3)]), scripts: { local_box: local, workers_ai: workers } });
    expect(local.calls[0]?.task).toBe("condense");
    expect(workers.calls.map((call) => call.task)).not.toContain("condense");
    expect(workers.calls.map(promptOf).join("\n")).not.toContain("RESTRICTED REPLY");
    expect(searched).toEqual([expect.objectContaining({ question: FOLLOW_UP, searchedQuery: `${FIRST}\n${FOLLOW_UP}` })]);
    expect(rewriteOf(outcome)).toBe("unavailable");
  });

  it("searches the new question alone when the conversation cannot be read", async () => {
    for (const loaded of [{ ok: false, kind: "backend", detail: "x" }, historyOf([user(1, FIRST)])] as StoreResult<unknown>[]) {
      const { outcome, searched, local } = await turn({ loaded });
      expect(searched[0]).not.toHaveProperty("searchedQuery");
      expect(local.calls.map((call) => call.task)).not.toContain("condense");
      expect(rewriteOf(outcome)).toBe("history_unavailable");
    }
  });

  it("records every attempt of the rewrite in the run audit, also when nothing was found", async () => {
    const good = await turn({ found: false });
    expect(good.outcome).toMatchObject({ kind: "delivered", status: "refused", persisted: true });
    const run = good.outcome.kind === "delivered" ? good.outcome.runId : "";
    expect((await good.audit.listAttempts(ORG_COMPANY1, run)).map((row) => row.attemptId)).toEqual([`${run}:1:condense`]);

    const bad = await turn({ found: false, scripts: { local_box: failingBox() } });
    const failedRun = bad.outcome.kind === "delivered" ? bad.outcome.runId : "";
    expect((await bad.audit.listAttempts(ORG_COMPANY1, failedRun)).map((row) => [row.attemptId, row.outcome])).toEqual([[`${failedRun}:1:condense`, "timeout"]]);
  });

  it("stores and commits nothing when the rewrite breaks, because its attempts are not known", async () => {
    const { outcome, searched, store, audit } = await turn({ healthThrows: true });
    expect(outcome).toMatchObject({ kind: "audit_failure", reason: "compose_failed" });
    expect(searched).toEqual([]);
    expect(store.completed).toEqual([]);
    expect(audit.commits()).toEqual([]);
  });

  it("stores what was searched instead of the question, with the highest class of its messages", async () => {
    const quotesConfidential = await turn({ loaded: historyOf([user(1, FIRST), reply(2, "The short baseline uses 60 m.", "client_confidential"), asked(3)]) });
    expect(storedText(quotesConfidential)).toEqual({ text: REWRITE, dataClass: "client_confidential", origin: "condensed" });
    expect(storedText(await turn({ found: false }))).toEqual({ text: REWRITE, dataClass: "internal", origin: "condensed" });
    expect(storedText(await turn({ found: false, scripts: { local_box: failingBox() } }))).toEqual({
      text: `${FIRST}\n${FOLLOW_UP}`,
      dataClass: "internal",
      origin: "unavailable",
    });
  });

  it("stores no search text when the question itself was searched", async () => {
    const same = { local_box: fakeAdapter("local_box", [answered(FOLLOW_UP, "open-weights-alpha")]) };
    const tooLong = historyOf([user(1, "x".repeat(1_990)), asked(3)]);
    const searchedAsAsked = [
      { loaded: historyOf([asked(1)]) },
      { loaded: { ok: false, kind: "backend", detail: "x" } as const },
      { loaded: tooLong, scripts: { local_box: failingBox() } },
      { scripts: same },
    ];
    for (const options of searchedAsAsked) expect(storedText(await turn({ found: false, ...options }))).toBeNull();
  });

  it("logs how the search text was made, and none of its words", async () => {
    const record = chatRunRecord((await turn()).outcome);
    expect(record).toMatchObject({ searchRewrite: "condensed" });
    expect(JSON.stringify(record)).not.toContain("baseline");
  });
});

function failingBox() {
  return fakeAdapter("local_box", [failed("timeout", true)]);
}
