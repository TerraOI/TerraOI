import { describe, expect, it } from "vitest";

import { decodeXmlText } from "./xml-text";

describe("decodeXmlText (T-212)", () => {
  it("decodes the five predefined XML entities", () => {
    expect(decodeXmlText("R&amp;D")).toBe("R&D");
    expect(decodeXmlText("&lt;5 kg")).toBe("<5 kg");
    expect(decodeXmlText("&gt;2 m")).toBe(">2 m");
    expect(decodeXmlText("&quot;max&quot; &apos;min&apos;")).toBe(`"max" 'min'`);
  });

  it("decodes hex and decimal character references", () => {
    expect(decodeXmlText("&#x2264;5 kg")).toBe("≤5 kg");
    expect(decodeXmlText("&#X2264;5 kg")).toBe("≤5 kg");
    expect(decodeXmlText("&#8804;5 kg")).toBe("≤5 kg");
    expect(decodeXmlText("&#x1F681;")).toBe("\u{1F681}");
  });

  it("decodes &amp; last, so a double-encoded reference stays literal", () => {
    expect(decodeXmlText("&amp;#60;")).toBe("&#60;");
    expect(decodeXmlText("&amp;#x3C;")).toBe("&#x3C;");
    expect(decodeXmlText("&amp;lt;5 kg")).toBe("&lt;5 kg");
    expect(decodeXmlText("&amp;amp;")).toBe("&amp;");
  });

  it("replaces an out-of-range or null character reference with U+FFFD", () => {
    expect(decodeXmlText("a&#0;b")).toBe("a�b");
    expect(decodeXmlText("a&#x110000;b")).toBe("a�b");
    expect(decodeXmlText("a&#9999999;b")).toBe("a�b");
  });

  it("replaces a surrogate character reference with U+FFFD, so no lone surrogate reaches jsonb", () => {
    expect(decodeXmlText("S&#xD800;")).toBe("S\uFFFD");
    expect(decodeXmlText("x&#xDFFF;y")).toBe("x\uFFFDy");
    expect(decodeXmlText("&#55296;&#57343;")).toBe("\uFFFD\uFFFD");
    expect(decodeXmlText("&#xD7FF;&#xE000;")).toBe("\uD7FF\uE000");
    expect(JSON.stringify(decodeXmlText("a&#xDC00;b"))).not.toMatch(/\\ud[89a-f]/i);
  });

  it("decodes each reference once: a numeric reference that yields & is not decoded again", () => {
    expect(decodeXmlText("&#x26;#60;")).toBe("&#60;");
    expect(decodeXmlText("&#38;lt;")).toBe("&lt;");
    expect(decodeXmlText("&#x26;amp;")).toBe("&amp;");
  });

  it("leaves unknown named references and whitespace untouched", () => {
    expect(decodeXmlText("a&nbsp;b")).toBe("a&nbsp;b");
    expect(decodeXmlText("  120\tkg \n")).toBe("  120\tkg \n");
    expect(decodeXmlText("")).toBe("");
  });
});
