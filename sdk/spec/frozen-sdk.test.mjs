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
// preflight. Nothing a site calls changed. The same day, signed-in calls to
// the data API too: a POST with its method in ?method= and its token in its
// body, which sdk.naru.pub turns back into the request (website.ts).
const FROZEN = {
  "1.0.0/naru.js":
    "f60e37454bbf2f7a19a8db09437bbf65b0eb68ec7ac20b2e6d3128075ad9ddf4",
  "1.0.0/naru.d.ts":
    "834f017bbc2fed42e002fcdf2d8dce4b29298cdd62c9c79e7912d2ac2c396b08",
  // 2026-11-29: a live connection's reconnections are spread over seconds
  // and back off on 1013, so a server restart's dropped pages do not all
  // come back at once; and a token Naru refused is not sent again (site
  // code's own AUTH_REQUIRED keeps it). Nothing a site calls changed.
  // 2026-12-04, later: queries started in one turn of a page's code go as
  // one request, sdk.naru.pub's _queries, answered query by query. Nothing
  // a site calls changed.
  "1.1.0/naru.js":
    "2aebc0ba24121ceabd89400e70453170d49f4df67943478423142f7c382e6d5d",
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
