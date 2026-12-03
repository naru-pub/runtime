import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

// A frozen SDK's bytes: sites load them from their address, and build-sdk.mjs
// no longer looks at a version once it leaves VERSIONS. A change to what it
// does belongs in a new version. Only Naru's own moves can change one by hand
// (such as where its data API is), recorded in its release notes with the
// checksum that replaces the one here.
// 2026-12-04, 1.0.0 and 1.1.0: JSON bodies go without a Content-Type, as
// text/plain, so a visitor's query, mutation or write needs no CORS
// preflight. Nothing a site calls changed.
const FROZEN = {
  "1.0.0/naru.js":
    "73f223ed86dd55c547a09eb909f50cfad7af1704c6ae46a187505eaa7177b280",
  "1.0.0/naru.d.ts":
    "834f017bbc2fed42e002fcdf2d8dce4b29298cdd62c9c79e7912d2ac2c396b08",
  // 2026-11-29: a live connection's reconnections are spread over seconds
  // and back off on 1013, so a server restart's dropped pages do not all
  // come back at once; and a token Naru refused is not sent again (site
  // code's own AUTH_REQUIRED keeps it). Nothing a site calls changed.
  "1.1.0/naru.js":
    "83dd010c4eecf9b155c97563071b65e1db6e54c00b012ab863efdf3234e3d6ef",
  "1.1.0/naru.d.ts":
    "f0b5b53a9de75ba05f4fcb4ffb2758cae0df3312c60b18634e998e3c24410cc6",
  "1.1.0/functions.d.ts":
    "0ac893d4e72df03bfea1f682767e7bd32cbf490cc63b6733062d201faa4ff50a",
};

for (const [file, sha256] of Object.entries(FROZEN))
  test(`frozen SDK file ${file} is unchanged`, async () => {
    const bytes = await readFile(new URL(`../files/${file}`, import.meta.url));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
  });
