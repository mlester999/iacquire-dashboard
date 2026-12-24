import { describe, expect, it } from "vitest";
import { initials } from "@/lib/utils";

describe("initials helper", () => {
  it("ignores parenthetical suffixes and leading punctuation", () => {
    expect(initials("Brightside Roofing (QA)")).toBe("BR");
    expect(initials("Bailey Brightside (QA owner)")).toBe("BB");
    expect(initials("Cedar Valley Plumbing (QA, GoHighLevel)")).toBe("CP");
    expect(initials("Avery Admin (QA admin)")).toBe("AA");
  });

  it("preserves standard multi-word, single-word and empty inputs", () => {
    expect(initials("Oak & Alder Studio")).toBe("OS");
    expect(initials("Jane Doe")).toBe("JD");
    expect(initials("Solo")).toBe("S");
    expect(initials("   ")).toBe("?");
    expect(initials(null, "NA")).toBe("NA");
  });
});
