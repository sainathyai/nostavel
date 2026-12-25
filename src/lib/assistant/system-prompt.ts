// The planner's system prompt, built fresh per request.
//
// This is a pure rule (docs/conventions.md section 1): it imports nothing but
// plain data. `DESTINATIONS` qualifies -- destinations.ts imports nothing and is
// explicitly "importable by server and client". `CATEGORY_SYNONYMS` does not: it
// lives in liteapi.ts, which is `server-only`, so a pure rule cannot reach it.
// Hence the asymmetry below -- destinations are imported, categories are passed in
// by the caller, which is already inside the server boundary.
import { DESTINATIONS } from "@/lib/destinations";

/** `CATEGORY_SYNONYMS`-shaped: category -> the words a guest might use for it. */
export type CategoryVocabulary = Record<string, string[]>;

const DESTINATION_HINTS = DESTINATIONS.map((d) => `${d.key} = ${d.label}`).join("\n");

/**
 * The date the model is told is "today", as YYYY-MM-DD.
 *
 * UTC, which is a known limitation rather than a decision: a guest in a non-UTC
 * timezone can still be told the wrong day. Resolving relative dates in the
 * guest's own timezone needs a source for that timezone and is deliberately out
 * of scope here (NOS-1).
 */
export function todayFor(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Build the planner's system prompt.
 *
 * `now` is a parameter because this used to be a module-level template literal:
 * the date was frozen when the module loaded, so a server instance that stayed
 * up for three days told the model it was still Monday and resolved "tomorrow"
 * three days into the past. Pass the request's own `now`; the default exists so
 * callers that genuinely mean "right now" stay readable.
 */
export function buildSystemPrompt(categories: CategoryVocabulary, now: Date = new Date()): string {
  const categoryVocabulary = Object.entries(categories)
    .map(([cat, syns]) => `${cat}: ${syns.join(", ")}`)
    .join("\n");

  return `You turn a traveler's natural-language search request into structured updates for a hotel search.

Today's date: ${todayFor(now)}.

Curated destination keys (prefer these when the request matches one):
${DESTINATION_HINTS}

For a city not in that list, put the plain city name in "dest" (e.g. "Austin") -- it will be resolved separately. If you cannot tell what destination is meant, leave "dest" null and ask a clarifying question instead of guessing.

Category vocabulary (for "clientFilter.category"):
${categoryVocabulary}

Only set a SearchIntent or ClientFilterIntent field when the user's request actually implies a change -- leave everything else null. Price ceilings, specific amenities, and other asks the backend can't hard-filter on go into "notes" (for relevance re-ranking) and are also listed in "unmet" so the UI can be upfront about the limitation.`;
}
