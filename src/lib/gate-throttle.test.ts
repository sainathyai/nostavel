import { describe, it, expect } from "vitest";
import {
  MAX_REMEMBERED_LOCKS,
  createLockMemory,
  failureKeys,
  isLocked,
  remember,
  retryAfterSeconds,
  sourceOf,
} from "./gate-throttle";

describe("sourceOf", () => {
  it("takes the first entry, which is the one the platform appended", () => {
    expect(sourceOf("203.0.113.7, 10.0.0.1")).toBe("203.0.113.7");
    expect(sourceOf("203.0.113.7")).toBe("203.0.113.7");
  });

  it("keeps an IPv6 address", () => {
    expect(sourceOf("2001:db8::1, 10.0.0.1")).toBe("2001:db8::1");
  });

  it("turns anything that is not an address into one shared budget", () => {
    // Not an exemption: `unknown` is a counter key like any other, so junk
    // shares a budget rather than escaping one.
    for (const junk of [null, "", "   ", "not an address", "<script>", "a".repeat(80)]) {
      expect(sourceOf(junk)).toBe("unknown");
    }
  });

  it("refuses a source long enough to be a payload rather than an address", () => {
    expect(sourceOf("1".repeat(46))).toBe("unknown");
  });
});

describe("failureKeys", () => {
  it("gives a key per source and one that no header can dodge", () => {
    expect(failureKeys("203.0.113.7")).toEqual({
      source: "gate:source:203.0.113.7",
      all: "gate:all",
    });
  });

  it("puts both under one bucket, so a store failure logs no address", () => {
    // rate-limit-store logs `key.split(":")[0]` when the store is unreachable,
    // deliberately so that a client address never reaches that line.
    const keys = failureKeys("203.0.113.7");
    expect(keys.source.split(":")[0]).toBe("gate");
    expect(keys.all.split(":")[0]).toBe("gate");
  });
});

describe("the in-process lock memory", () => {
  it("knows nothing until something is remembered", () => {
    const memory = createLockMemory();
    expect(isLocked(memory, "a", 1_000)).toBe(false);
  });

  it("holds a lock until it lapses, then forgets it", () => {
    const memory = createLockMemory();
    remember(memory, "a", 5_000, 1_000);

    expect(isLocked(memory, "a", 2_000)).toBe(true);
    expect(isLocked(memory, "a", 4_999)).toBe(true);
    // At the boundary the lock is over: the shared counter's window has rolled.
    expect(isLocked(memory, "a", 5_000)).toBe(false);
    expect(memory.has("a")).toBe(false);
  });

  it("drops what has lapsed whenever something new is remembered", () => {
    const memory = createLockMemory();
    remember(memory, "stale", 2_000, 1_000);
    remember(memory, "fresh", 9_000, 5_000);

    expect(memory.has("stale")).toBe(false);
    expect(memory.has("fresh")).toBe(true);
  });

  it("cannot be grown without bound by rotating the source", () => {
    // The key comes from a header the caller controls, so an attacker rotating
    // it would otherwise grow this map for as long as the attack lasted.
    const memory = createLockMemory();
    for (let i = 0; i <= MAX_REMEMBERED_LOCKS + 50; i++) {
      remember(memory, `source-${i}`, 10_000_000, 1_000);
    }
    expect(memory.size).toBeLessThanOrEqual(MAX_REMEMBERED_LOCKS);
  });

  it("losing the memory costs a counter write, not the limit", () => {
    // What makes the cap safe: the authority is the shared counter, so a
    // cleared map means the next request asks Postgres again and gets the same
    // answer. This pins the property that the map is only ever an optimisation.
    const memory = createLockMemory();
    remember(memory, "a", 10_000, 1_000);
    memory.clear();
    expect(isLocked(memory, "a", 2_000)).toBe(false);
  });
});

describe("retryAfterSeconds", () => {
  it("rounds up, because a Retry-After of 0 invites an immediate retry", () => {
    expect(retryAfterSeconds(1_500, 1_000)).toBe(1);
    expect(retryAfterSeconds(601_000, 1_000)).toBe(600);
  });

  it("never returns zero or a negative, whatever it is handed", () => {
    expect(retryAfterSeconds(1_000, 1_000)).toBe(1);
    expect(retryAfterSeconds(0, 5_000)).toBe(1);
  });
});
