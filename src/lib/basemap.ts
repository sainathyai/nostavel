// Which basemap file to read, and from where. Pure: no fetch, no DOM.
//
// WHY THIS MOVED OUT OF THE CLIENT. The browser used to probe
// `build.protomaps.com` itself, walking back from today until a daily build
// answered. That stopped working - not because the builds went away, but
// because the host stopped answering browsers:
//
//   $ curl -I -H 'Range: bytes=0-0' https://build.protomaps.com/20261202.pmtiles
//   HTTP/1.1 206 Partial Content          <- the file is there
//   Content-Range: bytes 0-0/140079386298
//
//   $ curl -X OPTIONS -H 'Origin: https://...run.app' \
//       -H 'Access-Control-Request-Headers: range' .../20261202.pmtiles
//   HTTP/1.1 403 Forbidden                <- and no Access-Control-* header
//
// A `Range` header is not CORS-safelisted, so every fetch the map makes needs
// that preflight to succeed. It does not, so each candidate threw, the probe
// returned null, and every map in the app rendered "The map is unavailable
// right now" - with a console error that looks like the file is missing when
// it is not. Measured 2026-12-02.
//
// The fix is to stop asking the browser to make a cross-origin range request.
// `/api/basemap` resolves the date server-side and `/api/basemap/<file>`
// forwards the ranges, so from the page's point of view the basemap is a file
// on our own origin and CORS never enters into it.
//
// WHAT THIS IS NOT. It is not self-hosting. The planet build is **140 GB**, so
// "copy one snapshot to our own storage" means cutting a regional extract, not
// copying the file; that is still the right answer before real traffic, and it
// is a ticket rather than this change. What this buys is a map that works
// today, with no new vendor, no new key and nothing to store.

/** Protomaps' public daily planet build. The only host this app will proxy. */
export const BASEMAP_HOST = "https://build.protomaps.com";

/**
 * How far back to look for a build that still exists.
 *
 * Measured 2026-08-20: builds are deleted after about five days. Ten days of
 * lookback is twice that, which is enough to survive a gap in their publishing
 * without pretending a month-old map is fine.
 */
export const LOOKBACK_DAYS = 10;

/** The file name for a build `daysAgo` days before `now`, e.g. `20261202.pmtiles`. */
export function buildFileName(daysAgo: number, now: Date = new Date()): string {
  const d = new Date(now.getTime());
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return `${d.toISOString().slice(0, 10).replace(/-/g, "")}.pmtiles`;
}

/** Newest first, the file names worth trying. */
export function candidateFileNames(now: Date = new Date()): string[] {
  return Array.from({ length: LOOKBACK_DAYS }, (_, i) => buildFileName(i, now));
}

/**
 * Exactly eight digits and the extension, nothing else.
 *
 * This is the whole of the proxy's safety: the host is a constant and the path
 * is this shape, so no request from a browser can aim the server at another
 * URL. A date that does not exist upstream simply 404s, which is a fine answer.
 */
export function isBuildFileName(file: string): boolean {
  return /^\d{8}\.pmtiles$/.test(file);
}

/** The upstream URL for a validated file name, or null when it is not one. */
export function upstreamUrl(file: string): string | null {
  return isBuildFileName(file) ? `${BASEMAP_HOST}/${file}` : null;
}
