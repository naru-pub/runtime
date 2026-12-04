import { test } from "node:test";
import assert from "node:assert/strict";
import { browser } from "./sdk-browser.mjs";

// Queries a page starts together go as one request, sdk.naru.pub's
// _queries, answered one JSON line per query as each is done (website.ts
// `batch`). The same in every SDK file that has queries.
const MEMBER = "naru:member:https://naru.pub:alice";
const TOKEN = `m.${"t".repeat(43)}`;
const BATCH = "https://sdk.naru.pub/api/data/v1/alice/_queries";
const lines = (...answers) =>
  new Response(
    answers.map((answer) => `${JSON.stringify(answer)}\n`).join(""),
    {
      headers: { "Content-Type": "application/x-ndjson" },
    },
  );
const callsOf = (call) => JSON.parse(call.body).calls;

for (const version of ["1.1.0", "1.2.0"]) {
  const load = () => import(`../files/${version}/naru.js`);

  test(`${version}: queries started together go as one request, each answered alone`, async () => {
    const { createNaru, NaruError } = await load();
    await browser(async ({ calls, respond }) => {
      const naru = createNaru();
      respond((call) =>
        call.url.href === BATCH
          ? lines(
              { i: 2, status: 200, body: { result: "c" } },
              {
                i: 1,
                status: 403,
                body: {
                  error: { code: "ACCESS_DENIED", message: "No.", site: true },
                },
              },
              { i: 0, status: 200, body: { result: ["a"] } },
            )
          : Response.json({}),
      );
      const [a, b, c] = await Promise.allSettled([
        naru.query("board:recent", { board: "free" }),
        naru.query("board:secret"),
        naru.query("me/profile:get"),
      ]);
      assert.equal(calls.length, 1);
      const [batch] = calls;
      assert.equal(batch.url.href, BATCH);
      assert.equal(batch.method, "POST");
      // A visitor's goes as a simple request, like one query alone.
      assert.deepEqual(batch.headers, {});
      assert.deepEqual(callsOf(batch), [
        { name: "board:recent", args: { board: "free" } },
        { name: "board:secret", args: null },
        { name: "me/profile:get", args: null },
      ]);
      assert.deepEqual(a, { status: "fulfilled", value: ["a"] });
      assert.equal(b.status, "rejected");
      assert.ok(b.reason instanceof NaruError);
      assert.equal(b.reason.code, "ACCESS_DENIED");
      assert.equal(b.reason.message, "No.");
      assert.deepEqual(c, { status: "fulfilled", value: "c" });
    });
  });

  test(`${version}: one query, a mutation, and a query that waits on another go alone`, async () => {
    const { createNaru } = await load();
    await browser(async ({ calls, respond }) => {
      const naru = createNaru();
      respond(() => Response.json({ result: 1 }));
      await naru.query("board:recent");
      await Promise.all([
        naru.mutate("board:write"),
        naru.mutate("board:write"),
      ]);
      await naru.query("board:recent").then(() => naru.query("board:count"));
      assert.deepEqual(
        calls.map((call) => call.url.pathname.split("/").slice(5).join("/")),
        [
          "_query/board:recent",
          "_mutate/board:write",
          "_mutate/board:write",
          "_query/board:recent",
          "_query/board:count",
        ],
      );
    });
  });

  test(`${version}: a member's batch carries their token, and a refused token signs them out`, async () => {
    const { createNaru } = await load();
    await browser(async ({ calls, respond, local }) => {
      local.set(
        MEMBER,
        JSON.stringify({
          accessToken: TOKEN,
          expiresAt: Date.now() + 3600000,
          memberId: "m-1",
        }),
      );
      const member = await createNaru().members.session();
      respond(() =>
        lines(
          { i: 0, status: 200, body: { result: 1 } },
          {
            i: 1,
            status: 401,
            body: { error: { code: "AUTH_REQUIRED", message: "Sign in." } },
          },
        ),
      );
      const settled = await Promise.allSettled([
        member.query("board:recent"),
        member.query("me:session"),
      ]);
      const [batch] = calls;
      assert.equal(batch.url.href, BATCH);
      assert.equal(batch.headers.Authorization, `Bearer ${TOKEN}`);
      assert.equal(batch.wire.url.searchParams.get("method"), "POST");
      assert.deepEqual(batch.wire.headers, {});
      assert.equal(settled[0].value, 1);
      assert.equal(settled[1].reason.code, "AUTH_REQUIRED");
      assert.equal(local.has(MEMBER), false);
    });
  });

  test(`${version}: without batches on the server, each query goes alone; unanswered ones fail`, async () => {
    const { createNaru } = await load();
    await browser(async ({ calls, respond }) => {
      const naru = createNaru();
      respond((call) =>
        call.url.href === BATCH
          ? Response.json(
              { error: { code: "NOT_FOUND", message: "Not found." } },
              { status: 404 },
            )
          : Response.json({ result: call.url.pathname.split(":").at(-1) }),
      );
      assert.deepEqual(
        await Promise.all([naru.query("a:one"), naru.query("a:two")]),
        ["one", "two"],
      );
      assert.equal(calls.length, 3);
      respond(() => lines({ i: 0, status: 200, body: { result: 1 } }));
      const settled = await Promise.allSettled([
        naru.query("a:one"),
        naru.query("a:two"),
      ]);
      assert.equal(settled[0].value, 1);
      assert.equal(settled[1].reason.code, "UNAVAILABLE");
    });
  });

  test(`${version}: an aborted query leaves its batch`, async () => {
    const { createNaru } = await load();
    await browser(async ({ calls, respond }) => {
      const naru = createNaru();
      respond(() =>
        lines(
          { i: 0, status: 200, body: { result: 1 } },
          { i: 1, status: 200, body: { result: 2 } },
        ),
      );
      const stop = new AbortController();
      const queries = [
        naru.query("a:one", null, { signal: stop.signal }),
        naru.query("a:two"),
        naru.query("a:three"),
      ];
      stop.abort();
      const settled = await Promise.allSettled(queries);
      assert.equal(settled[0].reason.name, "AbortError");
      assert.deepEqual(callsOf(calls[0]), [
        { name: "a:two", args: null },
        { name: "a:three", args: null },
      ]);
      assert.deepEqual([settled[1].value, settled[2].value], [1, 2]);
    });
  });
}
