// The two routes that put the basemap on our own origin (the CORS fix).
//
// Nothing here reaches Protomaps: `fetch` is stubbed, so these assert what the
// routes DO with an upstream answer. That the real upstream answers correctly
// through this proxy was verified against it directly - the `pmtiles` library
// read the header and a 168 KB Austin tile at z10 through `/api/basemap/...`
// on 2026-12-02.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GET as bytes } from "./[file]/route";

const FILE = "20261202.pmtiles";

function params(file: string) {
  return { params: Promise.resolve({ file }) };
}

function upstream(status: number, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : new Uint8Array([1, 2, 3]), { status, headers });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/basemap/<file> forwards the range and nothing else", () => {
  it("passes the caller's Range upstream and returns the 206 with its content-range", async () => {
    // PMTiles reads the whole file through ranges, so these headers ARE the
    // contract. A 200 with the full body instead would try to hand the browser
    // 140 GB.
    const fetchMock = vi.fn().mockResolvedValue(
      upstream(206, { "content-range": "bytes 0-16383/140079386298", "content-length": "16384" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await bytes(
      new Request(`http://localhost/api/basemap/${FILE}`, { headers: { range: "bytes=0-16383" } }),
      params(FILE),
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 0-16383/140079386298");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("cache-control")).toContain("max-age=");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://build.protomaps.com/${FILE}`);
    expect((init.headers as Record<string, string>).Range).toBe("bytes=0-16383");
  });

  it("works without a Range, because the first read may not send one", async () => {
    const fetchMock = vi.fn().mockResolvedValue(upstream(200, { "content-length": "3" }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await bytes(new Request(`http://localhost/api/basemap/${FILE}`), params(FILE));

    expect(response.status).toBe(200);
    expect((fetchMock.mock.calls[0][1].headers as Record<string, string>).Range).toBeUndefined();
  });

  it("refuses a name that is not a dated build WITHOUT calling out at all", async () => {
    // The assertion that matters is `not.toHaveBeenCalled`: a 400 that still
    // made the request would be an open proxy with tidy manners.
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    for (const bad of ["evil.pmtiles", "../../etc/passwd", "20261202.pmtiles.bak", "latest.pmtiles"]) {
      const response = await bytes(new Request(`http://localhost/api/basemap/${bad}`), params(bad));
      expect(response.status, bad).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes an upstream 404 through, because a deleted build is not our error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(upstream(404)));
    const response = await bytes(new Request(`http://localhost/api/basemap/${FILE}`), params(FILE));
    expect(response.status).toBe(404);
  });

  it("answers 502 when the upstream cannot be reached, and leaks nothing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("getaddrinfo ENOTFOUND build.protomaps.com")));
    const response = await bytes(new Request(`http://localhost/api/basemap/${FILE}`), params(FILE));
    const body = await response.text();

    expect(response.status).toBe(502);
    expect(body).not.toContain("ENOTFOUND");
    expect(body).not.toContain("protomaps");
  });
});

describe("GET /api/basemap resolves which build is live", () => {
  beforeEach(() => {
    // The route memoizes its answer in module scope for an hour, which is the
    // point of it - so each test needs its own copy of the module.
    vi.resetModules();
  });

  it("returns the newest build that answers, and stops looking there", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(upstream(404))
      .mockResolvedValueOnce(upstream(206, { "content-range": "bytes 0-0/140079386298" }));
    vi.stubGlobal("fetch", fetchMock);

    const { GET } = await import("./route");
    const response = await GET();
    const body = (await response.json()) as { file: string };

    expect(response.status).toBe(200);
    expect(body.file).toMatch(/^\d{8}\.pmtiles$/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Yesterday's build, since today's answered 404.
    expect(fetchMock.mock.calls[1][0]).toContain(body.file);
  });

  it("does not re-probe on the next call", async () => {
    const fetchMock = vi.fn().mockResolvedValue(upstream(206));
    vi.stubGlobal("fetch", fetchMock);

    const { GET } = await import("./route");
    await GET();
    await GET();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("says 503 and logs why when no build in the window answers", async () => {
    // Every map then shows "the map is unavailable right now", which is honest.
    // This line is the only way anyone finds out it is the builds and not us.
    const fetchMock = vi.fn().mockResolvedValue(upstream(404));
    vi.stubGlobal("fetch", fetchMock);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { GET } = await import("./route");
    const response = await GET();

    expect(response.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(10);
    const entry = JSON.parse(String(warn.mock.calls[0][0])) as Record<string, unknown>;
    expect(entry).toMatchObject({ severity: "WARNING", event: "basemap.unavailable" });
  });

  it("survives a candidate that throws instead of answering", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValue(upstream(206));
    vi.stubGlobal("fetch", fetchMock);

    const { GET } = await import("./route");
    expect((await GET()).status).toBe(200);
  });
});
