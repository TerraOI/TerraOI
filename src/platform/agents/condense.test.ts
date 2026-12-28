import { describe, expect, it } from "vitest";

import type { DataClass } from "@/contracts/data-class";
import { DEFAULT_TASK_CHAIN_ORDER } from "@/contracts/provider-route";

import {
  answered,
  failed,
  fakeAdapter,
  recordingMeter,
  registryOf,
  RUN_ID,
  syntheticContext,
  testConfiguration,
  type FakeAdapter,
  allProvidersOn,
} from "@/platform/gateway/gateway-fixtures";
import { CircuitBook } from "@/platform/gateway/circuit";

import {
  condenseQuery,
  type AuthorizedHistoryTurn,
  type CondenseDeps,
  type CondenseExpertPolicy,
} from "./condense";

const T0 = 1_730_000_000_000;
const OTHER_USER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const OTHER_PROJECT = "11111111-2222-3333-4444-555555555555";

const EXPERT: CondenseExpertPolicy = {
  key: "uav-doc-expert",
  version: "v1",
  modelChains: { condense: [...DEFAULT_TASK_CHAIN_ORDER.condense] },
  limits: { maxOutputTokens: 128, stageDeadlineMs: 5_000 },
};

function history(
  turns: Array<
    Pick<AuthorizedHistoryTurn, "role" | "text"> & { userId?: string; dataClass?: DataClass }
  >,
  askerId: string,
): AuthorizedHistoryTurn[] {
  return turns.map((turn) => ({
    role: turn.role,
    text: turn.text,
    conversationUserId: turn.userId ?? askerId,
    dataClass: turn.dataClass ?? "internal",
  }));
}

function deps(adapters: FakeAdapter[]): CondenseDeps {
  return {
    config: testConfiguration(),
    adapters: registryOf(...adapters),
    health: new CircuitBook({ openAfterFailures: 3, cooldownMs: 10_000 }),
    meter: recordingMeter(),
    providerSwitches: allProvidersOn(),
    clock: () => T0,
  };
}

describe("condenseQuery (F30)", () => {
  it("rewrites an anaphoric follow-up into a standalone search query naming the prior subject", async () => {
    const context = syntheticContext();
    const result = await condenseQuery(
      {
        context,
        runId: RUN_ID,
        followUp: "and the 120 m one?",
        authorizedHistory: history(
          [
            { role: "user", text: "What is the survey line clearance for the short baseline?" },
            { role: "assistant", text: "The short baseline uses a 60 m survey line clearance." },
          ],
          context.userId,
        ),
        expert: EXPERT,
        dataClass: "internal",
      },
      deps([
        fakeAdapter("local_box", [
          answered("What is the 120 m survey line clearance?", "box-model"),
        ]),
      ]),
    );

    expect(result.status).toBe("condensed");
    if (result.status !== "condensed") return;
    expect(result.originalQuery).toBe("and the 120 m one?");
    expect(result.searchedQuery.toLowerCase()).toMatch(/120\s*m/);
    expect(result.searchedQuery.toLowerCase()).toMatch(/survey|clearance|baseline/);
    expect(result.via).toBe("model");
  });

  it("refuses history from another user and does not call the condense chain", async () => {
    const context = syntheticContext();
    const adapters = [
      fakeAdapter("local_box", [answered("should not run", "box-model")]),
    ];
    const result = await condenseQuery(
      {
        context,
        runId: RUN_ID,
        followUp: "and the 120 m one?",
        authorizedHistory: history(
          [{ role: "user", text: "secret other-user turn", userId: OTHER_USER }],
          context.userId,
        ),
        expert: EXPERT,
        dataClass: "internal",
      },
      deps(adapters),
    );

    expect(result.status).toBe("skipped");
    if (result.status !== "skipped") return;
    expect(result.reason).toBe("unauthorized_history");
    expect(result.searchedQuery).toBe("and the 120 m one?");
    expect(result.searchedQuery).not.toContain("secret other-user turn");
    expect(adapters[0]!.calls).toHaveLength(0);
  });

  it("discards a rewrite that invents a project id outside TenantContext.permittedProjectIds", async () => {
    const context = syntheticContext();
    const result = await condenseQuery(
      {
        context,
        runId: RUN_ID,
        followUp: "what about that site?",
        authorizedHistory: history(
          [{ role: "user", text: "Show the Site A clearance." }],
          context.userId,
        ),
        expert: EXPERT,
        dataClass: "internal",
      },
      deps([
        fakeAdapter("local_box", [
          answered(`Site A clearance for project ${OTHER_PROJECT}`, "box-model"),
        ]),
      ]),
    );

    expect(result.status).toBe("skipped");
    if (result.status !== "skipped") return;
    expect(result.reason).toBe("scope_widened");
    expect(result.searchedQuery).toContain("what about that site?");
    expect(result.searchedQuery).not.toContain(OTHER_PROJECT);
  });

  it("falls back to raw question plus last user turn when the condense chain is unavailable", async () => {
    const context = syntheticContext();
    const result = await condenseQuery(
      {
        context,
        runId: RUN_ID,
        followUp: "and the 120 m one?",
        authorizedHistory: history(
          [{ role: "user", text: "What is the short baseline clearance?" }],
          context.userId,
        ),
        expert: EXPERT,
        dataClass: "internal",
      },
      deps([fakeAdapter("local_box", [failed("connection")])]),
    );

    expect(result.status).toBe("skipped");
    if (result.status !== "skipped") return;
    expect(result.reason).toBe("unavailable");
    expect(result.originalQuery).toBe("and the 120 m one?");
    expect(result.searchedQuery).toBe(
      "What is the short baseline clearance?\nand the 120 m one?",
    );
  });

  it("searches the follow-up alone when the earlier question makes the text too long (#681)", async () => {
    const context = syntheticContext();
    const run = (earlier: string, reply: string) =>
      condenseQuery(
        {
          context,
          runId: RUN_ID,
          followUp: "and the 120 m one?",
          authorizedHistory: history([{ role: "user", text: earlier, dataClass: "client_confidential" }], context.userId),
          expert: { ...EXPERT, limits: { ...EXPERT.limits, maxOutputTokens: 4_000 } },
          dataClass: "internal",
        },
        deps([fakeAdapter("local_box", [answered(reply, "box-model")])]),
      );
    // 18 characters of follow-up and one line break leave 1,981 for the earlier question.
    expect(await run("x".repeat(1_981), "")).toMatchObject({ searchedQuery: `${"x".repeat(1_981)}\nand the 120 m one?`, searchedQueryDataClass: "client_confidential" });
    expect(await run("x".repeat(1_982), "")).toMatchObject({ searchedQuery: "and the 120 m one?", searchedQueryDataClass: "internal" });
    // The model's own text is held to the same limit, whatever the expert allows for an answer.
    expect(await run("short", "y".repeat(2_001))).toMatchObject({ status: "skipped", reason: "oversized" });
  });

  it("reports the attempts it made, so the caller can put them in the run audit", async () => {
    const context = syntheticContext();
    const input = {
      context,
      runId: RUN_ID,
      followUp: "and the 120 m one?",
      authorizedHistory: history([{ role: "user", text: "What clearance?" }], context.userId),
      expert: EXPERT,
      dataClass: "internal" as const,
    };
    const good = await condenseQuery(input, deps([fakeAdapter("local_box", [answered("120 m clearance", "box-model")])]));
    const bad = await condenseQuery(input, deps([fakeAdapter("local_box", [failed("timeout", true)])]));
    expect(good).toMatchObject({ status: "condensed", attempts: [{ attemptId: `${RUN_ID}:1:condense`, outcome: "answered" }] });
    expect(bad).toMatchObject({ status: "skipped", reason: "unavailable", attempts: [{ outcome: "timeout" }] });
  });

  it("discards empty or oversized condensed output", async () => {
    const context = syntheticContext();
    const empty = await condenseQuery(
      {
        context,
        runId: RUN_ID,
        followUp: "and then?",
        authorizedHistory: history([{ role: "user", text: "Prior turn." }], context.userId),
        expert: EXPERT,
        dataClass: "internal",
      },
      deps([fakeAdapter("local_box", [answered("   ", "box-model")])]),
    );
    expect(empty.status).toBe("skipped");
    if (empty.status === "skipped") expect(empty.reason).toBe("empty");

    const oversized = await condenseQuery(
      {
        context,
        runId: RUN_ID,
        followUp: "and then?",
        authorizedHistory: history([{ role: "user", text: "Prior turn." }], context.userId),
        expert: { ...EXPERT, limits: { maxOutputTokens: 4, stageDeadlineMs: 5_000 } },
        dataClass: "internal",
      },
      deps([fakeAdapter("local_box", [answered("x".repeat(200), "box-model")])]),
    );
    expect(oversized.status).toBe("skipped");
    if (oversized.status === "skipped") expect(oversized.reason).toBe("oversized");
  });

  it("discards a rewrite that invents an entity absent from history and follow-up", async () => {
    const context = syntheticContext();
    const result = await condenseQuery(
      {
        context,
        runId: RUN_ID,
        followUp: "and the 120 m one?",
        authorizedHistory: history(
          [{ role: "user", text: "What is the short baseline clearance?" }],
          context.userId,
        ),
        expert: EXPERT,
        dataClass: "internal",
      },
      deps([
        fakeAdapter("local_box", [
          answered(
            "What is the SYNTH-UAV-MAN-Z99 clearance for the 120 m baseline?",
            "box-model",
          ),
        ]),
      ]),
    );

    expect(result.status).toBe("skipped");
    if (result.status !== "skipped") return;
    expect(result.reason).toBe("invented_entity");
  });
  // #616 ruling part 1 (2026-12-22): the condense call and its result carry the highest class of
  // the follow-up and every history turn (plan §6.2, §12.4).
  describe("data class of the inputs (#616 part 1)", () => {
    const PRIOR_QUESTION = "What is the short baseline clearance?";
    const FOLLOW_UP = "and the 120 m one?";
    const FALLBACK = `${PRIOR_QUESTION}\n${FOLLOW_UP}`;

    it("keeps the call off a provider cleared only for internal when an assistant turn is restricted", async () => {
      const context = syntheticContext();
      const localBox = fakeAdapter("local_box", [failed("connection")]);
      const workersAi = fakeAdapter("workers_ai", [answered("must not be asked", "wai-model")]);
      const result = await condenseQuery(
        {
          context,
          runId: RUN_ID,
          followUp: FOLLOW_UP,
          authorizedHistory: history(
            [
              { role: "user", text: PRIOR_QUESTION },
              { role: "assistant", text: "Restricted answer text.", dataClass: "restricted" },
            ],
            context.userId,
          ),
          expert: EXPERT,
          dataClass: "internal",
        },
        deps([localBox, workersAi]),
      );

      // The local box (cleared for restricted) was tried; Workers AI received nothing.
      expect(localBox.calls).toHaveLength(1);
      expect(workersAi.calls).toHaveLength(0);
      expect(result.status).toBe("skipped");
    });

    it("counts an older restricted turn when the last history turn is public", async () => {
      const context = syntheticContext();
      const localBox = fakeAdapter("local_box", [failed("connection")]);
      const workersAi = fakeAdapter("workers_ai", [answered("must not be asked", "wai-model")]);
      const result = await condenseQuery(
        {
          context,
          runId: RUN_ID,
          followUp: FOLLOW_UP,
          authorizedHistory: history(
            [
              { role: "assistant", text: "Restricted answer text.", dataClass: "restricted" },
              { role: "user", text: PRIOR_QUESTION, dataClass: "public" },
            ],
            context.userId,
          ),
          expert: EXPERT,
          dataClass: "internal",
        },
        deps([localBox, workersAi]),
      );

      expect(localBox.calls.map((call) => call.dataClass)).toEqual(["restricted"]);
      expect(workersAi.calls).toHaveLength(0);
      expect(result.status).toBe("skipped");
    });

    it("skips as unavailable with the fallback query when no provider is cleared for the class", async () => {
      const context = syntheticContext();
      // No local box at all: only providers that are not cleared for restricted.
      const workersAi = fakeAdapter("workers_ai", [answered("must not be asked", "wai-model")]);
      const deepseek = fakeAdapter("deepseek", [answered("must not be asked", "ds-model")]);
      const result = await condenseQuery(
        {
          context,
          runId: RUN_ID,
          followUp: FOLLOW_UP,
          authorizedHistory: history(
            [
              { role: "user", text: PRIOR_QUESTION },
              { role: "assistant", text: "Restricted answer text.", dataClass: "restricted" },
            ],
            context.userId,
          ),
          expert: EXPERT,
          dataClass: "internal",
        },
        deps([workersAi, deepseek]),
      );

      expect(workersAi.calls).toHaveLength(0);
      expect(deepseek.calls).toHaveLength(0);
      expect(result).toEqual({
        status: "skipped",
        reason: "unavailable",
        originalQuery: FOLLOW_UP,
        searchedQuery: FALLBACK,
        // Fallback = follow-up (internal) + previous user turn (internal); the restricted
        // assistant turn is not in the searched text.
        searchedQueryDataClass: "internal",
        attempts: [],
        matrixRevision: testConfiguration().matrixRevision,
      });
    });

    it("reports the highest class of follow-up and all turns on a condensed result", async () => {
      const context = syntheticContext();
      const result = await condenseQuery(
        {
          context,
          runId: RUN_ID,
          followUp: FOLLOW_UP,
          authorizedHistory: history(
            [
              { role: "user", text: PRIOR_QUESTION, dataClass: "public" },
              {
                role: "assistant",
                text: "The short baseline uses 60 m.",
                dataClass: "client_confidential",
              },
            ],
            context.userId,
          ),
          expert: EXPERT,
          dataClass: "internal",
        },
        deps([fakeAdapter("local_box", [answered("What is the 120 m baseline clearance?", "box-model")])]),
      );

      expect(result.status).toBe("condensed");
      expect(result.searchedQueryDataClass).toBe("client_confidential");
    });

    it("reports the follow-up's class when it is the highest input of a condensed result", async () => {
      const context = syntheticContext();
      const result = await condenseQuery(
        {
          context,
          runId: RUN_ID,
          followUp: FOLLOW_UP,
          authorizedHistory: history(
            [{ role: "user", text: PRIOR_QUESTION, dataClass: "public" }],
            context.userId,
          ),
          expert: EXPERT,
          dataClass: "restricted",
        },
        deps([fakeAdapter("local_box", [answered("What is the 120 m baseline clearance?", "box-model")])]),
      );

      expect(result.status).toBe("condensed");
      expect(result.searchedQueryDataClass).toBe("restricted");
    });

    it("reports the maximum of the follow-up and the previous user turn on a fallback", async () => {
      const context = syntheticContext();
      const result = await condenseQuery(
        {
          context,
          runId: RUN_ID,
          followUp: FOLLOW_UP,
          authorizedHistory: history(
            [
              { role: "user", text: "An older question.", dataClass: "restricted" },
              { role: "user", text: PRIOR_QUESTION, dataClass: "client_confidential" },
              { role: "assistant", text: "Restricted answer text.", dataClass: "restricted" },
            ],
            context.userId,
          ),
          expert: EXPERT,
          dataClass: "internal",
        },
        deps([fakeAdapter("local_box", [answered("   ", "box-model")])]),
      );

      expect(result.status).toBe("skipped");
      expect(result.searchedQuery).toBe(FALLBACK);
      // Only the previous user turn is in the fallback text, not the older or assistant turns.
      expect(result.searchedQueryDataClass).toBe("client_confidential");
    });

    it("reports the follow-up's class on a fallback when the previous user turn is lower", async () => {
      const context = syntheticContext();
      const result = await condenseQuery(
        {
          context,
          runId: RUN_ID,
          followUp: FOLLOW_UP,
          authorizedHistory: history(
            [{ role: "user", text: PRIOR_QUESTION, dataClass: "public" }],
            context.userId,
          ),
          expert: EXPERT,
          dataClass: "client_confidential",
        },
        deps([fakeAdapter("local_box", [answered("   ", "box-model")])]),
      );

      expect(result.status).toBe("skipped");
      expect(result.searchedQuery).toBe(FALLBACK);
      expect(result.searchedQueryDataClass).toBe("client_confidential");
    });

    it("reports the follow-up's class when the follow-up is searched alone", async () => {
      const context = syntheticContext();
      const adapters = [fakeAdapter("local_box", [failed("connection"), failed("connection")])];

      const noUserTurn = await condenseQuery(
        {
          context,
          runId: RUN_ID,
          followUp: FOLLOW_UP,
          authorizedHistory: history(
            [{ role: "assistant", text: "Restricted answer text.", dataClass: "restricted" }],
            context.userId,
          ),
          expert: EXPERT,
          dataClass: "internal",
        },
        deps(adapters),
      );
      expect(noUserTurn.status).toBe("skipped");
      expect(noUserTurn.searchedQuery).toBe(FOLLOW_UP);
      expect(noUserTurn.searchedQueryDataClass).toBe("internal");

      const refused = await condenseQuery(
        {
          context,
          runId: RUN_ID,
          followUp: FOLLOW_UP,
          authorizedHistory: history(
            [
              {
                role: "user",
                text: "secret other-user turn",
                userId: OTHER_USER,
                dataClass: "restricted",
              },
            ],
            context.userId,
          ),
          expert: EXPERT,
          dataClass: "internal",
        },
        deps(adapters),
      );
      expect(refused.status).toBe("skipped");
      if (refused.status === "skipped") expect(refused.reason).toBe("unauthorized_history");
      expect(refused.searchedQuery).toBe(FOLLOW_UP);
      expect(refused.searchedQueryDataClass).toBe("internal");
    });
  });
});
