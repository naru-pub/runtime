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
  // 2026-12-04: released.
  "1.2.0/naru.js":
    "9ac26ca92bff494b47bad049a14c79ce36b919dae7330e14db8ee42b9317edba",
  "1.2.0/naru.d.ts":
    "9fdaf331082d27e3b3f547cd1bd20cf5cc6534e31f84cd0161677bb8a35511a3",
  "1.2.0/functions.d.ts":
    "2852af1c1eab27287fe8d020a266055adbcfa95afcde947fc6ccd8b33ed7ae55",
  "1.2.0/handoff.js":
    "6614474fc5ae57150edd5fe39cd38d29f1cda0ca3749874c49336d1589615baa",
  "1.2.0/handoff.d.ts":
    "9994e6b50bd549425688eaf76d22492c5fa6cae746b751bc663ae64413d30b5e",
};

for (const [file, sha256] of Object.entries(FROZEN))
  test(`frozen SDK file ${file} is unchanged`, async () => {
    const bytes = await readFile(new URL(`../files/${file}`, import.meta.url));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
  });
