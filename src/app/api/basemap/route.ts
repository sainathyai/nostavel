// Which daily basemap build is live right now. See src/lib/basemap.ts for why
// the browser cannot answer this question for itself any more.
//
// One tiny range request per candidate, newest first, and the answer is cached
// in the instance for an hour: several maps may mount per page and a page may
// be reloaded all day, and none of that should re-probe ten URLs.
import { candidateFileNames, upstreamUrl } from "@/lib/basemap";
import { logWarning } from "@/lib/log";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" } as const;
/** Long enough that nobody re-probes all day, short enough to find a new build. */
const MEMO_MS = 60 * 60_000;

let cached: { file: string; at: number } | null = null;

export async function GET() {
  if (cached && Date.now() - cached.at < MEMO_MS) {
    return Response.json({ file: cached.file }, { headers: NO_STORE });
  }

  for (const file of candidateFileNames()) {
    const url = upstreamUrl(file);
    if (!url) continue;
    try {
      // One byte proves the object exists without pulling any payload. A live
      // build answers 206; a deleted one answers 404.
      const res = await fetch(url, { headers: { Range: "bytes=0-0" }, cache: "no-store" });
      if (res.ok || res.status === 206) {
        // The body is one byte and nobody wants it, but an unread body keeps
        // the connection from being reused.
        await res.arrayBuffer().catch(() => undefined);
        cached = { file, at: Date.now() };
        return Response.json({ file }, { headers: NO_STORE });
      }
    } catch {
      // One candidate failing is not fatal; try the next date.
    }
  }

  // Every map falls back to "the map is unavailable right now", which is the
  // honest thing to show. This line is how anyone finds out why.
  logWarning(
    "basemap.unavailable",
    `No basemap build answered in the last ${candidateFileNames().length} days, so every map will render its unavailable state.`,
    { host: upstreamUrl(candidateFileNames()[0]) },
  );
  return Response.json({ error: "no basemap build available" }, { status: 503, headers: NO_STORE });
}
