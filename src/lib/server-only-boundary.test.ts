import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

// Convention under test: docs/conventions.md §2 ("`server-only` is a real
// boundary") and .agents/rules/security.md — every module that can reach a
// secret starts with `import "server-only";` before any other import, so a
// bundler misconfiguration cannot pull it into a client bundle.
//
// WHAT NOS-20 CHANGED, AND WHY THE OLD VERSION OF THIS FILE COULD NOT SEE IT.
//
// NOS-15 closed threat-model gap G4 for `webhook-auth.ts` and added this scan.
// Both of its review gates then pointed out that the boundary was still open in
// places the scan could not look. None of it was introduced by NOS-15; it was
// made visible by it. Three separate blind spots, all now closed:
//
//   1. THE ROOT. The scan read `src/lib` only, so `src/auth.ts` and every API
//      route were never examined at all. It now reads `src/lib`, `src/app/api`
//      and `src/auth.ts` — server code that can reach a secret, and no wider
//      (NOS-20 keeps the whole-repository version out of scope).
//   2. THE NAMES. The signal was a hardcoded list of four signing-secret
//      variables, so `RESEND_API_KEY` and `AUTH_GOOGLE_SECRET` were invisible.
//      It is now any environment variable whose name ends in SECRET, API_KEY,
//      PASSWORD, TOKEN or _KEY, which is the shape of a credential rather than
//      a list someone has to remember to extend.
//   3. THE SHAPE OF THE READ. Only `process.env.NAME` was matched, so a
//      destructured read (`const { RESEND_API_KEY } = process.env`) or an
//      indexed one slipped past. All three forms are matched now, and
//      `crypto.subtle.verify` joins the primitives beside `.importKey` and
//      `.sign`.
//
// The five modules this found on its first run were `src/auth.ts`,
// `src/lib/email.ts`, `src/app/api/health/route.ts`,
// `src/app/api/webhooks/liteapi/route.ts` and
// `src/app/api/auth/[...nextauth]/route.ts`. The last was named in no ticket
// and no review: it reaches the session secret through `@/auth`, which is
// exactly the transitive case the widened root exists to catch.
//
// FALSE POSITIVES, WHICH THE TICKET ASKED BE EXPLAINED RATHER THAN ASSUMED
// AWAY. A module that merely mentions a secret in prose must not fail the
// suite. Comments are stripped before any signal is tested, so the paragraph
// you are reading — which names `process.env.AUTH_SECRET` — does not make this
// file match its own rule. String literals are deliberately NOT stripped,
// because `from "@/auth"` is an import specifier and blanking it would destroy
// the one signal that catches transitive access (it did, in the first draft of
// this change: `dal.ts` silently dropped out of the list). That is safe because
// every signal requires syntax a sentence does not have: the `process.env.`
// prefix, a destructuring assignment, or an import statement. A log line
// reading "RESEND_API_KEY is not set" matches nothing, and `email.ts` contains
// exactly that line.
//
// WHAT NO STATIC SCAN CAN CATCH. A secret handled only as a function argument,
// never read from the environment and never compared in the module itself, is
// invisible to this approach. That is a limit of scanning, not of this test,
// and needs a human in review.
//
// The "finds the modules" test below guards the scan itself: if a refactor
// makes the signal stop matching, that test fails loudly instead of the
// compliance tests passing over a shorter list. That is not hypothetical — it
// is how `signed-claim.ts` and `cron-auth.ts` were first noticed.

const LIB_DIR = __dirname; // this file lives at src/lib/server-only-boundary.test.ts
const SRC_DIR = resolve(LIB_DIR, "..");

/**
 * Where the boundary applies. Server code that can reach a secret, and no
 * wider: widening to the whole repository is explicitly out of scope (NOS-20),
 * and would start reporting on client components that cannot hold a secret.
 */
const SCAN_DIRS = [LIB_DIR, join(SRC_DIR, "app", "api")];
const SCAN_FILES = [join(SRC_DIR, "auth.ts")];

/**
 * The shape of a credential's name, rather than a list of the ones that exist
 * today. The old list was four signing secrets, which is why `RESEND_API_KEY`
 * was invisible for three months.
 */
const SECRET_NAME = /^[A-Z][A-Z0-9_]*(?:SECRET|API_KEY|PASSWORD|TOKEN|_KEY)$/;

/**
 * Proving or signing an identity. `crypto.subtle.verify` was missing and is the
 * other half of `.sign`; `from "@/auth"` is how a module reaches the session
 * secret without naming it (this is how `dal.ts` qualifies).
 */
const PRIMITIVE_SIGNAL =
  /timingSafeEqual|createHmac|crypto\.subtle\.(?:importKey|sign|verify)\(|from\s+["']@\/auth["']/;

type Dirent = { name: string; parentPath: string; isFile(): boolean };

function listFiles(): string[] {
  const found: string[] = [];
  for (const dir of SCAN_DIRS) {
    if (!existsSync(dir)) continue;
    const entries = readdirSync(dir, { recursive: true, withFileTypes: true }) as unknown as Dirent[];
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) {
        found.push(join(e.parentPath, e.name));
      }
    }
  }
  return [...found, ...SCAN_FILES.filter((f) => existsSync(f))];
}

/**
 * Comments removed, string literals kept. See the note on false positives
 * above: prose must not trip a signal, and an import specifier must still be
 * visible.
 */
function withoutComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

/** Every environment variable this module reads, however it reads it. */
function envNamesRead(code: string): string[] {
  const names = new Set<string>();
  for (const m of code.matchAll(/process\.env\.([A-Za-z0-9_]+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/process\.env\[\s*["']([A-Za-z0-9_]+)["']\s*\]/g)) names.add(m[1]);
  // const { RESEND_API_KEY, APP_ENV } = process.env
  for (const m of code.matchAll(/\{([^{}]*)\}\s*=\s*process\.env/g)) {
    for (const part of m[1].split(",")) {
      const name = part.split(":")[0]?.trim();
      if (name) names.add(name);
    }
  }
  return [...names];
}

/** Why this module is in scope, or null if it is not. */
function secretSignal(src: string): string | null {
  const code = withoutComments(src);
  const secrets = envNamesRead(code).filter((n) => SECRET_NAME.test(n)).sort();
  if (secrets.length > 0) return `reads ${secrets.join(", ")}`;
  if (PRIMITIVE_SIGNAL.test(code)) return "signs, verifies or resolves an identity";
  return null;
}

function secretHandlingModules(): string[] {
  return listFiles()
    .filter((f) => secretSignal(readFileSync(f, "utf8")) !== null)
    .sort();
}

function pathOf(file: string): string {
  return "src/" + relative(SRC_DIR, file).replace(/\\/g, "/");
}

/**
 * Strip a leading BOM and any comments at the very start of the file, so the
 * check looks at the first real statement rather than a doc comment above
 * it. Only the head of the file is touched — comments interleaved *after*
 * the first import (as in quote-token.ts, where a long explanatory comment
 * follows the two imports) are left alone.
 */
function stripLeadingComments(src: string): string {
  let s = src.replace(/^﻿/, "");
  for (;;) {
    const trimmed = s.replace(/^\s+/, "");
    if (trimmed.startsWith("//")) {
      const nl = trimmed.indexOf("\n");
      s = nl === -1 ? "" : trimmed.slice(nl + 1);
      continue;
    }
    if (trimmed.startsWith("/*")) {
      const end = trimmed.indexOf("*/");
      s = end === -1 ? "" : trimmed.slice(end + 2);
      continue;
    }
    s = trimmed;
    break;
  }
  return s;
}

function firstStatement(src: string): string {
  const stripped = stripLeadingComments(src);
  const line = stripped.split("\n", 1)[0] ?? "";
  return line.trim() || "(empty file)";
}

const SERVER_ONLY_FIRST = /^import\s+["']server-only["'];?/;
const SERVER_ONLY_ANYWHERE = /import\s+["']server-only["']/;

describe("server-only boundary (docs/conventions.md §2, T15/G4)", () => {
  const modules = secretHandlingModules();

  it("finds the modules the boundary applies to", () => {
    const names = modules.map(pathOf);
    // PINNED ON PURPOSE. A module that starts handling a secret has to be
    // noticed rather than happen to be correct, and a refactor that makes the
    // signal stop matching has to fail here rather than quietly shorten the
    // list the compliance tests below iterate.
    //
    // History of this list, because each entry was a surprise to someone:
    // signed-claim.ts arrived with NOS-9 and was caught on the first run;
    // cron-auth.ts with NOS-65; and NOS-20 added the five outside src/lib,
    // of which src/app/api/auth/[...nextauth]/route.ts was named in no ticket
    // and no review - it reaches the session secret through @/auth.
    expect(names).toEqual([
      "src/app/api/auth/[...nextauth]/route.ts",
      "src/app/api/health/route.ts",
      "src/app/api/webhooks/liteapi/route.ts",
      "src/auth.ts",
      "src/lib/cron-auth.ts",
      "src/lib/dal.ts",
      "src/lib/email.ts",
      "src/lib/guest-verify.ts",
      "src/lib/liteapi.ts",
      "src/lib/quote-token.ts",
      "src/lib/signed-claim.ts",
      "src/lib/webhook-auth.ts",
    ]);
  });

  it("looks beyond src/lib, which is the blind spot NOS-20 closed", () => {
    // The specific regression: for three months this scan read src/lib only,
    // so src/auth.ts - which reads AUTH_GOOGLE_SECRET and RESEND_API_KEY - was
    // never examined. If the root is ever narrowed again, this fails.
    const names = modules.map(pathOf);
    expect(names).toContain("src/auth.ts");
    expect(names.some((n) => n.startsWith("src/app/api/"))).toBe(true);
  });

  it("sees a secret read in any of the three shapes", () => {
    // Only `process.env.NAME` was matched before, so a destructured read was
    // invisible. Asserted against synthetic source rather than a real file, so
    // these stay true when the real files change.
    expect(secretSignal(`const x = process.env.RESEND_API_KEY;`)).toBe("reads RESEND_API_KEY");
    expect(secretSignal(`const { CRON_SECRET } = process.env;`)).toBe("reads CRON_SECRET");
    expect(secretSignal(`const x = process.env["ACCESS_PASSWORD"];`)).toBe("reads ACCESS_PASSWORD");
    expect(secretSignal(`await crypto.subtle.verify(alg, key, sig, data);`)).toBe(
      "signs, verifies or resolves an identity",
    );
  });

  it("is not tripped by prose, and is not blinded by it either", () => {
    // The unhappy path NOS-20 asked be stated: a module that only mentions a
    // secret in a comment or a message must not fail the suite.
    expect(secretSignal(`// reads process.env.AUTH_SECRET one day\nexport const a = 1;`)).toBeNull();
    expect(secretSignal(`/* process.env.CRON_SECRET */\nexport const a = 1;`)).toBeNull();
    expect(secretSignal(`throw new Error("RESEND_API_KEY is not set");`)).toBeNull();
    // ...while an import specifier, which is a string, must still be seen.
    expect(secretSignal(`import { auth } from "@/auth";`)).toBe(
      "signs, verifies or resolves an identity",
    );
  });

  it("ignores an environment variable that is not a credential", () => {
    expect(secretSignal(`const e = process.env.APP_ENV;`)).toBeNull();
    expect(secretSignal(`const { APP_SHA, APP_URL } = process.env;`)).toBeNull();
  });

  for (const file of modules) {
    const relPath = pathOf(file);

    it(`${relPath} starts with import "server-only" before any other import`, () => {
      const src = readFileSync(file, "utf8");
      const stripped = stripLeadingComments(src);

      if (SERVER_ONLY_FIRST.test(stripped)) return;

      const importsItLater = SERVER_ONLY_ANYWHERE.test(stripped);
      const reason = importsItLater
        ? `imports "server-only" after another import — it must be the first import in the file`
        : `is missing import "server-only" — this module ${secretSignal(src)}, ` +
          `and docs/conventions.md §2 requires "import \\"server-only\\";" before any other import`;

      expect.fail(`${relPath} ${reason}. First statement found: ${firstStatement(src)}`);
    });
  }
});
