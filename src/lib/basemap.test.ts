// Which file, and from where — the half of the basemap fix with no I/O in it.
import { describe, it, expect } from "vitest";
import { BASEMAP_HOST, buildFileName, candidateFileNames, isBuildFileName, upstreamUrl } from "./basemap";

const AT = new Date("2026-12-02T09:00:00.000Z");

describe("the dated file name", () => {
  it("names today's build, in UTC", () => {
    expect(buildFileName(0, AT)).toBe("20261202.pmtiles");
  });

  it("walks back across a month boundary", () => {
    // The naive version of this subtracts from the day-of-month and produces
    // `20261200`. Builds live about five days, so the first of the month is a
    // date this always has to cross.
    expect(buildFileName(2, new Date("2026-12-01T09:00:00.000Z"))).toBe("20261129.pmtiles");
    expect(buildFileName(1, new Date("2027-01-01T00:30:00.000Z"))).toBe("20261231.pmtiles");
  });

  it("offers ten candidates, newest first and all distinct", () => {
    const names = candidateFileNames(AT);
    expect(names).toHaveLength(10);
    expect(names[0]).toBe("20261202.pmtiles");
    expect(names.at(-1)).toBe("20261123.pmtiles");
    expect(new Set(names).size).toBe(10);
  });
});

describe("the file name is the proxy's only safety check", () => {
  it("accepts exactly eight digits and the extension", () => {
    expect(isBuildFileName("20261202.pmtiles")).toBe(true);
  });

  it("refuses anything else, including the shapes an attacker would try", () => {
    for (const bad of [
      "",
      "latest.pmtiles",
      "2026120.pmtiles",
      "202612021.pmtiles",
      "20261202.pmtiles.bak",
      "20261202.PMTILES",
      "../../etc/passwd",
      "../20261202.pmtiles",
      "20261202.pmtiles?x=1",
      "https://example.com/20261202.pmtiles",
      "20261202.pmtiles\n",
    ]) {
      expect(isBuildFileName(bad), bad || "(empty)").toBe(false);
      expect(upstreamUrl(bad), bad || "(empty)").toBeNull();
    }
  });

  it("builds a URL on one hardcoded host and no other", () => {
    // Without this the route would be an open proxy on a public URL, which is
    // a worse bug than the blank map it exists to fix.
    expect(upstreamUrl("20261202.pmtiles")).toBe(`${BASEMAP_HOST}/20261202.pmtiles`);
    expect(BASEMAP_HOST.startsWith("https://")).toBe(true);
  });
});
