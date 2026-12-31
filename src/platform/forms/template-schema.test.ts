import { describe, expect, it } from "vitest";

import { SEEDED_FORM_TEMPLATE_ROWS } from "./seeded-template-fixtures";
import {
  extractFormFields,
  mapFormTemplateRow,
  parseFormSubmissionEntries,
  pickDeclaredFormValues,
  renderSubmissionBodyText,
  toRawFormInputs,
  validateFormValues,
  type FormFieldSpec,
} from "./template-schema";

const uavTemplate = mapFormTemplateRow(SEEDED_FORM_TEMPLATE_ROWS[0]!);
const gprTemplate = mapFormTemplateRow(SEEDED_FORM_TEMPLATE_ROWS[2]!);

describe("extractFormFields", () => {
  it("orders fields by uiHints.order then field name and preserves hints and constraints", () => {
    const fields = extractFormFields(uavTemplate);
    expect(fields.map((f) => f.name)).toEqual(["airframe_check", "battery_pct", "weather_notes"]);
    expect(fields[0]).toMatchObject({
      name: "airframe_check",
      kind: "string",
      required: true,
      maxLength: 500,
      order: 1,
      helpText: "Tether, props and battery latches",
    });
    expect(fields[1]).toMatchObject({
      name: "battery_pct",
      kind: "number",
      required: true,
      order: 2,
      unit: "percent",
    });
    expect(fields[2]).toMatchObject({
      name: "weather_notes",
      kind: "string",
      required: true,
      maxLength: 2000,
      order: 3,
    });
  });

  it("rejects unsupported JSON Schema field types", () => {
    const badTemplate = {
      ...uavTemplate,
      jsonSchema: {
        type: "object",
        properties: { nested: { type: "array" } },
      },
    };
    expect(() => extractFormFields(badTemplate)).toThrow();
  });
});

describe("validateFormValues", () => {
  it("accepts valid UAV and GPR values against their exact published version", () => {
    const uav = validateFormValues(uavTemplate, "v1", {
      airframe_check: "Props and tether verified",
      battery_pct: 94.5,
      weather_notes: "Wind 4 m/s, clear visibility",
    });
    expect(uav.ok).toBe(true);

    const gpr = validateFormValues(gprTemplate, "v1", {
      line_id: "L-01",
      passes: 2,
    });
    expect(gpr.ok).toBe(true);
  });

  it("refuses a retired or re-versioned template naming the version validated (plan §16)", () => {
    const versionMismatch = validateFormValues(uavTemplate, "v0", {
      airframe_check: "ok",
      battery_pct: 90,
      weather_notes: "clear",
    });
    expect(versionMismatch).toEqual({
      ok: false,
      code: "version_closed",
      templateVersion: "v0",
      message: "Template version v0 is no longer open for submissions.",
    });

    const retired = validateFormValues({ ...uavTemplate, status: "retired" }, "v1", {
      airframe_check: "ok",
      battery_pct: 90,
      weather_notes: "clear",
    });
    expect(retired).toEqual({
      ok: false,
      code: "version_closed",
      templateVersion: "v1",
      message: "Template version v1 is no longer open for submissions.",
    });
  });

  it("refuses missing required fields, unknown fields, wrong scalar types, and oversized strings without echoing values", () => {
    const secretSentinel = "SECRET_UNTRUSTED_VALUE_991";

    const missing = validateFormValues(uavTemplate, "v1", { airframe_check: "ok" });
    expect(missing.ok).toBe(false);
    if (!missing.ok && missing.code === "validation") {
      expect(missing.fieldErrors.battery_pct).toBeDefined();
      expect(missing.fieldErrors.weather_notes).toBeDefined();
    }

    const unknown = validateFormValues(uavTemplate, "v1", {
      airframe_check: "ok",
      battery_pct: 90,
      weather_notes: "clear",
      injected_field: secretSentinel,
    });
    expect(unknown.ok).toBe(false);
    expect(JSON.stringify(unknown)).not.toContain(secretSentinel);

    const badNumber = validateFormValues(uavTemplate, "v1", {
      airframe_check: "ok",
      battery_pct: secretSentinel,
      weather_notes: "clear",
    });
    expect(badNumber.ok).toBe(false);
    expect(JSON.stringify(badNumber)).not.toContain(secretSentinel);

    const nonWholeInteger = validateFormValues(gprTemplate, "v1", {
      line_id: "L-01",
      passes: 2.5,
    });
    expect(nonWholeInteger.ok).toBe(false);

    const oversize = validateFormValues(uavTemplate, "v1", {
      airframe_check: "x".repeat(501),
      battery_pct: 90,
      weather_notes: "clear",
    });
    expect(oversize.ok).toBe(false);
  });
});

describe("validateFormValues: text the database cannot store", () => {
  it("refuses U+0000 in a string value as an error on that field, without echoing the value", () => {
    // Postgres jsonb has no NUL, so the save would be refused on every retry.
    const sentinel = "SECRET_UNTRUSTED_VALUE_992";
    const outcome = validateFormValues(uavTemplate, "v1", {
      airframe_check: "Props and tether verified",
      battery_pct: 94.5,
      weather_notes: `${sentinel}\u0000 clear visibility`,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok || outcome.code !== "validation") throw new Error("expected a validation refusal");
    expect(Object.keys(outcome.fieldErrors)).toEqual(["weather_notes"]);
    expect(outcome.message).toBe("Check the highlighted fields and try again.");
    expect(JSON.stringify(outcome)).not.toContain(sentinel);
  });
});

describe("parseFormSubmissionEntries", () => {
  it("coerces string inputs into declared scalar types and leaves bad numbers invalid for validation", () => {
    const parsed = parseFormSubmissionEntries(uavTemplate, {
      airframe_check: "Checked",
      battery_pct: "88.5",
      weather_notes: "Calm",
    });
    expect(parsed).toEqual({
      airframe_check: "Checked",
      battery_pct: 88.5,
      weather_notes: "Calm",
    });

    const bad = parseFormSubmissionEntries(uavTemplate, {
      airframe_check: "Checked",
      battery_pct: "not-a-number",
      weather_notes: "Calm",
    });
    expect(validateFormValues(uavTemplate, "v1", bad).ok).toBe(false);
  });

  const numberTemplate = {
    ...uavTemplate,
    jsonSchema: { type: "object", properties: { reading: { type: "number" }, serial: { type: "integer" } } },
    uiHints: {},
  } as typeof uavTemplate;
  const check = (field: string, typed: string) =>
    validateFormValues(numberTemplate, "v1", parseFormSubmissionEntries(numberTemplate, { [field]: typed }));

  it.each([
    ["serial", "12345678901234567"],
    ["serial", "-9007199254740993"],
    ["serial", " 9007199254740993 "],
    ["reading", "12345678901234567"],
    ["reading", "12345678901234567.5"],
  ])("refuses a whole number that would be stored as another one: %s = %s", (field, typed) => {
    const outcome = check(field, typed);
    if (outcome.ok || outcome.code !== "validation") throw new Error("expected a validation refusal");
    expect(outcome.fieldErrors).toEqual({ [field]: "This number has too many digits to be saved exactly." });
    expect(JSON.stringify(outcome)).not.toContain(typed.trim());
  });

  it.each([
    ["serial", "9007199254740991", 9007199254740991],
    ["serial", "10000000000000000000", 1e19],
    ["serial", "12345678901234567000", 12345678901234567000],
    ["reading", "100000000000000000000000", 1e23],
    ["serial", "-0", -0],
    ["serial", "0042", 42],
    ["reading", "-0.5", -0.5],
    ["reading", ".25", 0.25],
    ["reading", "3.14159265358979323846", Math.PI],
    ["reading", "6.022e23", 6.022e23],
  ])("still accepts %s = %s", (field, typed, stored) => {
    expect(check(field, typed)).toEqual({ ok: true, values: { [field]: stored } });
  });
});

describe("renderSubmissionBodyText", () => {
  it("renders deterministic field: value lines in uiHints.order order matching SQL form_submission_body_text", () => {
    const text = renderSubmissionBodyText(uavTemplate, {
      weather_notes: "Wind 4 m/s",
      airframe_check: "Tether checked",
      battery_pct: 92,
    });
    expect(text).toBe("airframe_check: Tether checked\nbattery_pct: 92\nweather_notes: Wind 4 m/s");
  });

  it("puts a field with order 1.0 first, as on the form and in pgTAP 170 (#1037)", () => {
    const template = {
      ...uavTemplate,
      jsonSchema: { type: "object", properties: { second: { type: "string" }, first: { type: "string" } } },
      uiHints: JSON.parse('{"first":{"order":1.0},"second":{"order":2}}') as typeof uavTemplate.uiHints,
    };
    expect(extractFormFields(template).map((field) => field.name)).toEqual(["first", "second"]);
    expect(renderSubmissionBodyText(template, { second: "b", first: "a" })).toBe("first: a\nsecond: b");
  });
});

describe("pickDeclaredFormValues and toRawFormInputs (#220 N1, N2 prefill)", () => {
  const fields: FormFieldSpec[] = [
    { name: "note", kind: "string", required: true, order: 1 },
    { name: "pct", kind: "number", required: true, order: 2 },
    { name: "passes", kind: "integer", required: true, order: 3 },
    { name: "checked", kind: "boolean", required: false, order: 4 },
  ];

  it("keeps declared keys whose stored JSON type matches the field", () => {
    expect(pickDeclaredFormValues(fields, { note: "ok", pct: 92.5, passes: 3, checked: true })).toEqual({
      note: "ok",
      pct: 92.5,
      passes: 3,
      checked: true,
    });
  });

  it("drops undeclared keys and values of the wrong type instead of showing them", () => {
    expect(
      pickDeclaredFormValues(fields, {
        note: 7,
        pct: "92",
        passes: 2.5,
        checked: "true",
        retired_field: "from an older version",
      }),
    ).toEqual({});
    expect(pickDeclaredFormValues(fields, { pct: Number.POSITIVE_INFINITY, passes: Number.NaN })).toEqual({});
  });

  it("turns prefilled values into renderer input state, blank where nothing was kept", () => {
    expect(toRawFormInputs(fields, { note: "ok", pct: 92.5, checked: true })).toEqual({
      note: "ok",
      pct: "92.5",
      passes: "",
      checked: true,
    });
    expect(toRawFormInputs(fields)).toEqual({ note: "", pct: "", passes: "", checked: false });
  });
});
