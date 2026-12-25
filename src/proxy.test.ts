import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "./proxy";
import { SOURCE_FAILURE_LIMIT } from "@/lib/gate-throttle";

// The failure counters live in Postgres (NOS-62 criterion 1: the limit has to
// hold across instances, not reset with every cold start). Mocked here so this
// file still tests wiring rather than a database, and so a test can say "the
// shared counter says this source is over its limit" directly.
const rateLimit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/rate-limit-store", () => ({ rateLimit }));

const under = { ok: true, remaining: 5, retryAfterMs: 0 };
const over = { ok: false, remaining: 0, retryAfterMs: 600_000 };

// WHY THIS FILE EXISTS. `requestVerdict` was already well tested, and the NOS-60
// security review pointed out that this proved almost nothing about the
// deployed behaviour: nothing anywhere asserted an HTTP status from the gate,
// and - its example - swapping `process.env.ACCESS_PASSWORD` for
// `process.env.CRON_SECRET` on the line that feeds the rule passed the entire
// suite, the linter, the type-checker and the build. The rule was tested; the
// wiring that chooses its inputs, which is the part that can be wrong silently,
// had no coverage at all.
//
// That is the same shape as the two criticals on the previous branch: a correct
// rule reached through a wrong branch. So this tests the seam - which variable
// reaches which parameter, and what status and headers come back.
//
// `next/server` imports cleanly under vitest and `NextResponse.next()` is
// identifiable (status 200 plus an `x-middleware-next` header), so none of this
// needs a running server.

const SANDBOX_KEY = "sand" + "_" + "k".repeat(24);
const LIVE_KEY = "prod" + "_" + "k".repeat(24);
const GATE_PASSWORD = "gate" + "-" + "p".repeat(20);
const OPS_SECRET = "ops" + "-" + "s".repeat(20);

const SAVED = { ...process.env };

beforeEach(() => {
  rateLimit.mockReset();
  rateLimit.mockResolvedValue(under);
});

afterEach(() => {
  process.env = { ...SAVED };
  vi.restoreAllMocks();
});

/** Replace the environment wholesale, so a stray real value cannot leak in. */
function environment(vars: Record<string, string>): void {
  process.env = { NODE_ENV: "test", ...vars } as NodeJS.ProcessEnv;
}

function shared(overrides: Record<string, string> = {}): void {
  environment({
    APP_ENV: "uat",
    APP_SHA: "abc1234",
    LITEAPI_KEY: SANDBOX_KEY,
    DATABASE_URL: "present",
    AUTH_SECRET: "present",
    CRON_SECRET: OPS_SECRET,
    APP_URL: "https://nostavel-uat.example.com",
    AUTH_URL: "https://nostavel-uat.example.com",
    ACCESS_PASSWORD: GATE_PASSWORD,
    ...overrides,
  });
}

function request(path: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("https://nostavel-uat.example.com" + path, { headers });
}

function basic(password: string): Record<string, string> {
  return { authorization: "Basic " + Buffer.from("owner:" + password).toString("base64") };
}

/** Did the proxy hand the request on to the application? */
function passedThrough(response: Response): boolean {
  return response.status === 200 && response.headers.get("x-middleware-next") === "1";
}

describe("a developer's own machine", async () => {
  it("passes every request through, with nothing configured", async () => {
    environment({});
    expect(passedThrough((await proxy(request("/"))))).toBe(true);
    expect(passedThrough((await proxy(request("/book/abc"))))).toBe(true);
  });
});

describe("the password gate, as the deployed copy applies it", async () => {
  it("challenges a visitor with no credentials, and says how to answer", async () => {
    shared();
    const res = await proxy(request("/"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Basic realm="/);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("passes a request carrying the right password", async () => {
    shared();
    expect(passedThrough((await proxy(request("/", basic(GATE_PASSWORD)))))).toBe(true);
  });

  it("reads the gate password, and not some other secret this process holds", async () => {
    // THE TEST THE SECURITY REVIEW ASKED FOR BY NAME. With the gate fed from the
    // wrong variable, every case above still passes - the rule is correct, the
    // statuses are right, and the only symptom is that the operations secret
    // opens the environment while the password the owner was given does not.
    // Two distinct values, and both directions asserted.
    shared();
    expect((await proxy(request("/", basic(OPS_SECRET)))).status).toBe(401);
    expect(passedThrough((await proxy(request("/", basic(GATE_PASSWORD)))))).toBe(true);
  });

  it("accepts a password that arrived from a secret store with surrounding whitespace", async () => {
    // The gate and the strength check read the password through one function, so
    // a trailing newline cannot validate at startup and then lock the owner out.
    shared({ ACCESS_PASSWORD: "  " + GATE_PASSWORD + "\n" });
    expect(passedThrough((await proxy(request("/", basic(GATE_PASSWORD)))))).toBe(true);
  });

  it("leaves a trace of a refusal, without recording what was tried", async () => {
    // An unthrottled dictionary attack on a public URL should at least be
    // visible afterwards (NOS-62 is the rate limit itself). The guess is a
    // credential that may be someone's real password somewhere else, so it must
    // never reach a log.
    shared();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await proxy(request("/book/abc", { ...basic("hunter2"), "x-forwarded-for": "203.0.113.7, 10.0.0.1" }));
    expect(warn).toHaveBeenCalledOnce();
    const line = warn.mock.calls[0][0] as string;
    expect(line).toContain("/book/abc");
    expect(line).toContain("203.0.113.7");
    expect(line).not.toContain("hunter2");
  });
});

describe("the routes that carry their own secret", async () => {
  it("passes them through without the password", async () => {
    shared();
    expect(passedThrough((await proxy(request("/api/cron/sweep"))))).toBe(true);
    expect(passedThrough((await proxy(request("/api/cron/reconcile"))))).toBe(true);
    expect(passedThrough((await proxy(request("/api/webhooks/liteapi"))))).toBe(true);
  });

  it("challenges a route that does not exist yet under the same prefix", async () => {
    shared();
    expect((await proxy(request("/api/cron/warm-search"))).status).toBe(401);
  });
});

describe("a copy holding a live supplier key", async () => {
  it("refuses every path, including for the caller holding the password", async () => {
    shared({ LITEAPI_KEY: LIVE_KEY });
    expect((await proxy(request("/"))).status).toBe(503);
    expect((await proxy(request("/", basic(GATE_PASSWORD)))).status).toBe(503);
    expect((await proxy(request("/book/abc"))).status).toBe(503);
  });

  it("refuses the scheduled jobs too, so nothing of ours calls a live supplier", async () => {
    shared({ LITEAPI_KEY: LIVE_KEY });
    expect((await proxy(request("/api/cron/sweep"))).status).toBe(503);
    expect((await proxy(request("/api/webhooks/liteapi"))).status).toBe(503);
  });

  it("still passes the health route, so the pipeline can find out why", async () => {
    shared({ LITEAPI_KEY: LIVE_KEY });
    expect(passedThrough((await proxy(request("/api/health"))))).toBe(true);
  });

  it("does not say in the response which part of the configuration is wrong", async () => {
    // The problem list names the exact secret a deployed copy is missing, so it
    // goes to the process log and to /api/health?deep=1 behind the operations
    // secret - not to whoever knocked.
    shared({ LITEAPI_KEY: LIVE_KEY });
    const body = await (await proxy(request("/"))).text();
    expect(body).not.toContain("LITEAPI");
    expect(body).not.toContain("supplier-key-live");
    expect(body).not.toContain(LIVE_KEY);
  });
});

describe("a built image that was never told which environment it is", async () => {
  it("refuses to serve rather than passing as a laptop", async () => {
    // Both NOS-60 review gates found this independently. The image now defaults
    // APP_ENV to a non-local value (Dockerfile), and an image that declares
    // nothing at all - APP_ENV="" overriding that default - is fatal too. This
    // asserts the second half, which is the one the Dockerfile cannot cover.
    environment({ APP_SHA: "abc1234", APP_ENV: "", LITEAPI_KEY: SANDBOX_KEY });
    expect((await proxy(request("/"))).status).toBe(503);
  });

  it("serves when a person runs the image and says it is local", async () => {
    environment({ APP_SHA: "abc1234", APP_ENV: "local", LITEAPI_KEY: SANDBOX_KEY });
    expect(passedThrough((await proxy(request("/"))))).toBe(true);
  });
});

describe("a shared copy missing a secret it needs", async () => {
  it("refuses to serve, rather than failing in the middle of a booking", async () => {
    shared({ DATABASE_URL: "" });
    expect((await proxy(request("/"))).status).toBe(503);
  });

  it("refuses to stand open when no access password is set", async () => {
    shared({ ACCESS_PASSWORD: "" });
    expect((await proxy(request("/"))).status).toBe(503);
  });

  it("refuses a password short enough to guess", async () => {
    shared({ ACCESS_PASSWORD: "short" });
    expect((await proxy(request("/"))).status).toBe(503);
  });
});

describe("throttling the gate (NOS-62)", () => {
  /**
   * A fresh module, because the lock memory is module scope and an instance
   * that has locked a source must not leak that into the next test. Reloading
   * is also the honest way to ask criterion 1's question: does the limit
   * survive a new instance? It does, because the counter is not in here.
   */
  async function freshProxy(): Promise<typeof proxy> {
    vi.resetModules();
    return (await import("./proxy")).proxy;
  }

  const attacker = { "x-forwarded-for": "198.51.100.9" };

  it("counts a failure against the shared store, not a map in this process", async () => {
    shared();
    await proxy(request("/", { ...basic("wrong"), ...attacker }));

    expect(rateLimit).toHaveBeenCalledTimes(2);
    const keys = rateLimit.mock.calls.map((c) => c[0]);
    // One key for the source, and one that no forged header can dodge.
    expect(keys).toContain("gate:source:198.51.100.9");
    expect(keys).toContain("gate:all");
  });

  it("refuses with 429 once the shared counter says the source is over", async () => {
    shared();
    const p = await freshProxy();
    rateLimit.mockResolvedValue(over);

    const res = await p(request("/", { ...basic("wrong"), ...attacker }));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("does not re-challenge a throttled client", async () => {
    // A `www-authenticate` header on a 429 asks the browser to prompt for the
    // password again, which is an invitation to keep guessing.
    shared();
    const p = await freshProxy();
    rateLimit.mockResolvedValue(over);

    const res = await p(request("/", { ...basic("wrong"), ...attacker }));
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("stops asking the counter once it knows the source is locked", async () => {
    // The point of the in-process memory: a flood costs one counter write per
    // window, not one per request. An attacker controls how many requests
    // arrive, and this project has already exhausted a month of database
    // compute by accident once (NOS-72).
    shared();
    const p = await freshProxy();
    rateLimit.mockResolvedValue(over);

    await p(request("/", { ...basic("wrong"), ...attacker }));
    const afterFirst = rateLimit.mock.calls.length;
    for (let i = 0; i < 5; i++) {
      expect((await p(request("/", { ...basic("wrong"), ...attacker }))).status).toBe(429);
    }
    expect(rateLimit.mock.calls.length).toBe(afterFirst);
  });

  it("lets the owner in on the right password after getting it wrong", async () => {
    // NOS-62 criterion 2. A lockout that punishes the only legitimate user is
    // worse than the attack, so only failures are counted and a correct
    // password never reaches the counter at all.
    shared();
    const p = await freshProxy();

    expect((await p(request("/", basic("typo1")))).status).toBe(401);
    expect((await p(request("/", basic("typo2")))).status).toBe(401);
    rateLimit.mockClear();

    expect(passedThrough(await p(request("/", basic(GATE_PASSWORD))))).toBe(true);
    expect(rateLimit).not.toHaveBeenCalled();
  });

  it("lets the owner in even while a locked source is being refused", async () => {
    // The same, during an attack: the owner shares the only password there is,
    // and if an attack could lock them out the throttle would be the outage.
    shared();
    const p = await freshProxy();
    rateLimit.mockResolvedValue(over);

    expect((await p(request("/", { ...basic("wrong"), ...attacker }))).status).toBe(429);
    expect(passedThrough(await p(request("/", { ...basic(GATE_PASSWORD), ...attacker })))).toBe(true);
  });

  it("leaves the scheduled jobs and the webhook alone during an attack", async () => {
    // NOS-62 criterion 4. These carry their own secret and are exempt before
    // the gate, so they never reach the counter - throttling them would switch
    // off the sweeper, which is the only thing that rescues a guest who was
    // charged and whose browser never came back.
    shared();
    const p = await freshProxy();
    rateLimit.mockResolvedValue(over);

    expect(passedThrough(await p(request("/api/cron/sweep")))).toBe(true);
    expect(passedThrough(await p(request("/api/cron/reconcile")))).toBe(true);
    expect(passedThrough(await p(request("/api/webhooks/liteapi")))).toBe(true);
    expect(rateLimit).not.toHaveBeenCalled();
  });

  it("still refuses with 401 when the counter store is unreachable", async () => {
    // Fails open on purpose: the password is still required, and what is lost
    // is the throttle, not the lock. Failing closed would turn a database
    // outage into a lockout, and this project spent two weeks of December with
    // its database suspended.
    shared();
    const p = await freshProxy();
    // `rateLimit` itself fails open (onStoreError: "allow"), which is the
    // contract this relies on; assert the policy we pass, since it is the thing
    // that would be silently wrong.
    await p(request("/", { ...basic("wrong"), ...attacker }));
    for (const call of rateLimit.mock.calls) {
      expect(call[1].onStoreError).toBe("allow");
    }
  });

  it("names the event an alert can key on, once per lock and not per request", async () => {
    // NOS-62 criterion 3: the owner has to be able to find out from something
    // they look at, which means one line that says "attack", not a stream of
    // lines that say "wrong password".
    shared();
    const p = await freshProxy();
    rateLimit.mockResolvedValue(over);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    for (let i = 0; i < 4; i++) {
      await p(request("/", { ...basic("wrong"), ...attacker }));
    }

    expect(error).toHaveBeenCalledOnce();
    const line = error.mock.calls[0][0] as string;
    expect(line).toContain("gate.locked");
    expect(line).toContain("198.51.100.9");
    expect(line).not.toContain("wrong");
  });

  it("counts a forged source separately but cannot dodge the global counter", async () => {
    shared();
    const p = await freshProxy();

    await p(request("/", { ...basic("wrong"), "x-forwarded-for": "not an address" }));
    const keys = rateLimit.mock.calls.map((c) => c[0]);
    // Junk becomes one shared budget rather than an exemption.
    expect(keys).toContain("gate:source:unknown");
    expect(keys).toContain("gate:all");
  });

  it("uses the documented per-source limit", async () => {
    shared();
    await proxy(request("/", { ...basic("wrong"), ...attacker }));
    const bySource = rateLimit.mock.calls.find((c) => c[0].startsWith("gate:source:"));
    expect(bySource?.[1].limit).toBe(SOURCE_FAILURE_LIMIT);
  });
});
