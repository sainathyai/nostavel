// Throttling the environment access gate (NOS-62).
//
// WHAT THIS PROTECTS. One shared password stands between the open internet and a
// deployed copy of this app, and until now nothing counted how many times it was
// guessed. A scanner that finds the URL could try passwords as fast as it could
// open connections. Two costs: a weak password eventually falls, and even an
// attack that never succeeds is billed per request on a platform that scales up
// under load.
//
// ONLY FAILURES ARE COUNTED, AND THAT IS THE WHOLE DESIGN.
//
// A correct password is never throttled, never locked out, and never reaches
// this file at all. That single decision buys three things:
//
//   1. The owner who mistypes the password twice and then gets it right gets in
//      (NOS-62 criterion 2). A lockout that punishes the only legitimate user is
//      worse than the attack it prevents.
//   2. It makes a GLOBAL limit safe. A per-source limit keyed on an
//      attacker-controlled header can be evaded by rotating the header, so there
//      is a second counter across all sources - which would be unacceptable if
//      it could ever lock out a legitimate request, and cannot, because a
//      legitimate request carries the right password and is gone before here.
//   3. Normal use costs nothing. The browser re-sends the credential, so an
//      ordinary page view never touches the counter store. The round trip is
//      paid by guessers and by the owner's own typos.
//
// THE IN-PROCESS LOCK IS ABOUT DATABASE COST, NOT SPEED. The counters live in
// Postgres because they have to hold across instances (NOS-10 put them there).
// But a write per failed attempt is a cost an attacker controls, and in November
// this project exhausted its whole monthly database compute allowance by
// accident (NOS-72), so an unbounded attacker-driven write is not a theoretical
// worry here. Once a source is known to be over its limit, the refusal is
// answered from memory for the rest of the window: a sustained flood costs one
// write per window per instance instead of one per request. The memory is an
// optimisation on top of the shared counter, never the authority.

/** Failed attempts from one source before it is refused outright. */
export const SOURCE_FAILURE_LIMIT = 10;

/**
 * Failed attempts from everywhere before the gate refuses outright.
 *
 * Deliberately far above the per-source limit: this is the backstop for a
 * distributed or source-spoofing attempt, not the primary rule. Safe only
 * because a correct password never reaches the counter (see above).
 */
export const GLOBAL_FAILURE_LIMIT = 60;

/** Both counters use the same window. */
export const FAILURE_WINDOW_MS = 10 * 60_000;

/**
 * How many locked sources one instance remembers.
 *
 * Bounded because the key comes from a header the caller controls: an attacker
 * rotating it would otherwise grow this map for as long as the attack lasted,
 * which is a memory leak with a motive. At the cap the map is cleared rather
 * than evicted one by one - losing the memory costs a database write per source,
 * not correctness, because the shared counter is the authority.
 */
export const MAX_REMEMBERED_LOCKS = 1_000;

/** Source -> the moment its lock lapses, in epoch milliseconds. */
export type LockMemory = Map<string, number>;

export function createLockMemory(): LockMemory {
  return new Map();
}

/** The two counter keys for one request. `all` is the key no header can dodge. */
export function failureKeys(source: string): { source: string; all: string } {
  return { source: `gate:source:${source}`, all: "gate:all" };
}

/** Is this source already known to be over its limit? */
export function isLocked(memory: LockMemory, source: string, nowMs: number): boolean {
  const until = memory.get(source);
  if (until === undefined) return false;
  if (until <= nowMs) {
    memory.delete(source);
    return false;
  }
  return true;
}

/** Remember that `source` is locked until `untilMs`, dropping what has lapsed. */
export function remember(memory: LockMemory, source: string, untilMs: number, nowMs: number): void {
  for (const [key, until] of memory) {
    if (until <= nowMs) memory.delete(key);
  }
  if (memory.size >= MAX_REMEMBERED_LOCKS) memory.clear();
  memory.set(source, untilMs);
}

/** Seconds to put in `Retry-After`, which must be a whole number and at least 1. */
export function retryAfterSeconds(untilMs: number, nowMs: number): number {
  return Math.max(1, Math.ceil((untilMs - nowMs) / 1000));
}

/**
 * The source of a request, for counting only.
 *
 * SPOOFABLE, AND TREATED AS SUCH. `x-forwarded-for` is set by the platform but
 * can be prefixed by the caller, which is the same weakness NOS-10 carries and
 * which NOS-62 explicitly says this must not depend on. It does not: a forged
 * value buys an attacker a fresh per-source budget and nothing more, because the
 * global counter is keyed on nothing at all. Anything unparseable becomes
 * `unknown`, which is one shared budget rather than an exemption.
 */
export function sourceOf(forwardedFor: string | null): string {
  const first = (forwardedFor ?? "").split(",")[0]?.trim();
  if (!first) return "unknown";
  // A log line and a counter key are both better off without arbitrary
  // attacker-controlled length or punctuation in them.
  if (first.length > 45 || /[^0-9a-fA-F:.]/.test(first)) return "unknown";
  return first;
}
