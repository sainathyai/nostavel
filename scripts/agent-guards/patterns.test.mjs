// Run: npm run test:agents
// Path strings only: this file never writes a key-shaped file into the tree,
// because the guard it tests would then refuse to commit the test itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isServiceAccountKey, pathViolation } from "./patterns.mjs";

const blocked = (path) =>
  assert.ok(pathViolation(path), `expected ${path} to be refused`);
const allowed = (path) =>
  assert.equal(pathViolation(path), null, `expected ${path} to be committable`);

// NOS-63 criterion 1: refused by path, without reading the file.
test("refuses a cloud service-account key by name", () => {
  for (const name of [
    "service-account.json",
    "service-account-uat.json",
    "nostavel-service-account.json",
    "gcp-key.json",
    "gcloud-deploy.json",
    "nostavel-credentials.json",
    "credentials.json",
    "my-credentials-prod.json",
    // The console's own default filename, which nobody renames.
    "nostavel-uat-1a2b3c4d5e6f.json",
    // Still refused somewhere other than the root.
    "infra/envs/uat/service-account.json",
    "Service-Account.JSON",
  ]) {
    blocked(name);
  }
});

test("says what it caught, without naming a secret", () => {
  const why = pathViolation("service-account.json");
  assert.match(why, /service-account key/);
  // A guard that echoes the credential is worse than no guard.
  assert.doesNotMatch(why, /BEGIN|PRIVATE/);
});

// NOS-63 criterion 2: the rule must not block what the build needs.
test("leaves the build's own json files alone", () => {
  for (const name of [
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "src/data/intl-cities.json",
    "src/data/us-cities.json",
    ".agents/policy.json",
    "src/db/migrations/meta/_journal.json",
    "src/db/migrations/meta/0007_snapshot.json",
  ]) {
    allowed(name);
  }
});

test("does not catch a look-alike that is not a key", () => {
  // Twelve hex characters, but no leading dash segment to make it the
  // console's shape, and a name a real project might carry.
  allowed("fixtures/abcdef123456.json");
  // "credential" singular is not the name a key arrives under.
  allowed("docs/credential-rotation.json");
  // The word appears in a directory, not the filename the rule reads.
  allowed("credentials/README.md");
});

test("every json file tracked today is still committable", () => {
  // The generic form of criterion 2: if this rule ever starts blocking a file
  // the repository already contains, this fails rather than the next commit.
  const tracked = execFileSync("git", ["ls-files", "*.json"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  assert.ok(tracked.length > 10, `expected to find the tracked json files, got ${tracked.length}`);
  for (const path of tracked) allowed(path);
});

test("the dockerignore list and this rule stay in step", () => {
  // .dockerignore is the build-context half of the same hole. If a name is
  // added there and not here, a key can still be committed.
  const ignore = readFileSync(".dockerignore", "utf8");
  assert.ok(ignore.includes("service-account"), "expected .dockerignore to carry the list");
  for (const name of ["service-account.json", "gcp-x.json", "gcloud-x.json", "x-credentials.json"]) {
    assert.ok(isServiceAccountKey(name), `${name} is in .dockerignore but not in the path rule`);
  }
});
