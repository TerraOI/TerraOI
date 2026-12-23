import { describe, expect, expectTypeOf, it } from "vitest";

import { ExpertKey, ServiceKey } from "./keys";

// ADR-0015 (#444, ruling #83): an expert key names what runs (`uav-expert`), a service key names what a
// tenant is entitled to (`uav-compliance`). They share one shape, so only the type can keep them apart.
// The `@ts-expect-error` lines are the test: `pnpm typecheck` fails if either assignment compiles.

describe("ServiceKey and ExpertKey", () => {
  it("are different types, neither assignable to the other or from a plain string", () => {
    const service = ServiceKey.parse("uav-compliance");
    const expert = ExpertKey.parse("uav-expert");

    // @ts-expect-error a service key is not an expert key
    const asExpert: ExpertKey = service;
    // @ts-expect-error an expert key is not a service key
    const asService: ServiceKey = expert;
    // @ts-expect-error a bare string is not an expert key; it must be parsed
    const expertFromString: ExpertKey = "uav-expert";
    // @ts-expect-error a bare string is not a service key either
    const serviceFromString: ServiceKey = "uav-compliance";

    expectTypeOf<ServiceKey>().not.toEqualTypeOf<ExpertKey>();
    expectTypeOf<ServiceKey>().toExtend<string>();
    expectTypeOf<ExpertKey>().toExtend<string>();
    expect([asExpert, asService, expertFromString, serviceFromString]).toEqual(["uav-compliance", "uav-expert", "uav-expert", "uav-compliance"]);
  });

  it("keep the shared shape at run time: the brand adds no check and changes no value", () => {
    for (const parse of [ServiceKey.parse, ExpertKey.parse]) {
      expect(parse("gpr")).toBe("gpr");
      expect(() => parse("GPR")).toThrow();
      expect(() => parse("-gpr")).toThrow();
      expect(() => parse("a".repeat(65))).toThrow();
    }
  });
});
