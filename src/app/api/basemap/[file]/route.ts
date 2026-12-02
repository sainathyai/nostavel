// The basemap's bytes, forwarded from our own origin so the browser never
// makes a cross-origin range request. See src/lib/basemap.ts for the measured
// reason this exists.
//
// WHAT IT FORWARDS, AND WHY SO LITTLE. `Range` in, and `content-range`,
// `content-length`, `accept-ranges` and the status out. PMTiles is read
// entirely through range requests, so those four are the contract; everything
// else the upstream sends is its business, not ours.
//
// THE SAFETY IS THE FILE NAME. The host is a constant and `isBuildFileName`
// allows exactly eight digits and `.pmtiles`, so nothing a caller sends can
// point this at another URL. Without that check this route would be an open
// proxy on a public URL, which is a far worse bug than a blank map.
import { isBuildFileName, upstreamUrl } from "@/lib/basemap";

export const dynamic = "force-dynamic";

/** A range of an immutable dated file never changes, so let the browser keep it. */
const CACHE = "public, max-age=86400";

export async function GET(request: Request, context: { params: Promise<{ file: string }> }) {
  const { file } = await context.params;
  const url = upstreamUrl(file);
  if (!url || !isBuildFileName(file)) {
    return Response.json({ error: "not a basemap build" }, { status: 400 });
  }

  const range = request.headers.get("range");
  let upstream: Response;
  try {
    upstream = await fetch(url, {
      headers: range ? { Range: range } : {},
      cache: "no-store",
    });
  } catch {
    // The map's own fallback covers this; a 502 is the honest status and the
    // detail stays out of the response because the caller is a browser.
    return Response.json({ error: "basemap upstream unreachable" }, { status: 502 });
  }

  if (!upstream.ok && upstream.status !== 206) {
    return Response.json({ error: "basemap build not available" }, { status: upstream.status });
  }

  const headers = new Headers({
    "content-type": "application/octet-stream",
    "accept-ranges": "bytes",
    "cache-control": CACHE,
  });
  for (const name of ["content-range", "content-length"]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }

  // Streamed rather than buffered: a range is small, but nothing here needs to
  // hold it in memory to pass it on.
  return new Response(upstream.body, { status: upstream.status, headers });
}
