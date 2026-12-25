import { readFileSync } from "node:fs";
import { describe, it, expect, vi, afterEach } from "vitest";
import { buildSystemPrompt, todayFor } from "./system-prompt";

const CATEGORIES = {
  boutique: ["boutique", "design hotel"],
  resort: ["resort", "all inclusive"],
};

function dateLineOf(prompt: string): string {
  const line = prompt.split("\n").find((l) => l.startsWith("Today's date:"));
  if (!line) throw new Error("prompt has no date line");
  return line;
}

describe("todayFor", () => {
  it("formats as YYYY-MM-DD with padding", () => {
    expect(todayFor(new Date("2026-01-05T12:00:00Z"))).toBe("2026-01-05");
  });

  it("uses UTC, not the host timezone", () => {
    // 23:30 in Austin on 3 March is already 4 March UTC. The prompt says UTC,
    // which is the documented limitation, so this asserts the known behaviour.
    expect(todayFor(new Date("2026-03-04T05:30:00Z"))).toBe("2026-03-04");
  });
});

describe("buildSystemPrompt", () => {
  it("tells the model the date it was given", () => {
    const prompt = buildSystemPrompt(CATEGORIES, new Date("2026-09-21T08:00:00Z"));
    expect(dateLineOf(prompt)).toBe("Today's date: 2026-09-21.");
  });

  it("renders the category vocabulary it was handed", () => {
    const prompt = buildSystemPrompt(CATEGORIES, new Date("2026-09-21T08:00:00Z"));
    expect(prompt).toContain("boutique: boutique, design hotel");
    expect(prompt).toContain("resort: resort, all inclusive");
  });

  it("includes the curated destination keys", () => {
    const prompt = buildSystemPrompt(CATEGORIES, new Date("2026-09-21T08:00:00Z"));
    expect(prompt).toContain("austin = ");
  });

  // NOS-1 acceptance criterion 3: a server that stays up across a five-day gap
  // must hand the model two dates five days apart, not the same frozen one.
  it("differs only in the date across a five-day gap", () => {
    const first = buildSystemPrompt(CATEGORIES, new Date("2026-09-21T08:00:00Z"));
    const second = buildSystemPrompt(CATEGORIES, new Date("2026-09-26T08:00:00Z"));

    expect(dateLineOf(first)).toBe("Today's date: 2026-09-21.");
    expect(dateLineOf(second)).toBe("Today's date: 2026-09-26.");
    // Everything else is identical: the fix changed the date, not the planner.
    expect(second.replace("2026-09-26", "2026-09-21")).toBe(first);
  });

  it("crosses a month and a year boundary", () => {
    expect(dateLineOf(buildSystemPrompt(CATEGORIES, new Date("2026-12-31T23:59:59Z"))))
      .toBe("Today's date: 2026-12-31.");
    expect(dateLineOf(buildSystemPrompt(CATEGORIES, new Date("2027-01-01T00:00:01Z"))))
      .toBe("Today's date: 2027-01-01.");
  });
});

describe("the clock is read per call, not at module load", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // This is the actual bug. The old code evaluated `new Date()` in a
  // module-level template literal, so the default below is the part that has to
  // stay lazy: if it is ever hoisted to a module constant again, these two
  // calls go back to agreeing and this test fails.
  it("gives a later date after time passes, with no argument", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-21T08:00:00Z"));
    const atLoad = buildSystemPrompt(CATEGORIES);

    vi.setSystemTime(new Date("2026-09-26T08:00:00Z"));
    const fiveDaysLater = buildSystemPrompt(CATEGORIES);

    expect(dateLineOf(atLoad)).toBe("Today's date: 2026-09-21.");
    expect(dateLineOf(fiveDaysLater)).toBe("Today's date: 2026-09-26.");
  });
});

describe("the planner action", () => {
  const source = readFileSync("src/app/actions/interpret-query.ts", "utf8");

  it("was found and still calls the builder", () => {
    // Guards against this whole file passing because the action was renamed.
    expect(source).toContain("buildSystemPrompt");
    expect(source).toContain("interpretQuery");
  });

  it("builds the prompt inside the handler, not at module scope", () => {
    const handlerAt = source.indexOf("export async function interpretQuery");
    const buildAt = source.indexOf("buildSystemPrompt(CATEGORY_SYNONYMS)");
    expect(handlerAt).toBeGreaterThan(-1);
    expect(buildAt).toBeGreaterThan(handlerAt);
  });

  it("reads no clock of its own", () => {
    // The regression this ticket exists for was a `new Date()` in a
    // module-level template literal in exactly this file.
    expect(source).not.toContain("new Date()");
  });
});
