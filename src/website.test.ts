import { describe, expect, test, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
const { dataApi } = await import("./website");
const { MAX_DOCUMENT_BYTES } = await import("./site-data/validation");

const TOKEN = "t".repeat(43);
const ORIGIN = "https://alice.naru.pub";

/** The data API with a control plane that records what reaches it. */
function api() {
  const passed: Request[] = [];
  const env = {
    SITES: {
      idFromName: () => ({}),
      get: () => {
        throw new Error("A signed-in request never reaches the object here.");
      },
    },
    PASSTHROUGH_ORIGIN: "http://control-plane.invalid",
    PASSTHROUGH: {
      fetch: async (request: Request) => {
        passed.push(request);
        return Response.json({ ok: true });
      },
    },
    EDGE_CACHE: "off",
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const send = (path: string, init: RequestInit) =>
    dataApi(
      new Request(`https://sdk.naru.pub/api/data/v1/alice/${path}`, init),
      env as never,
      ctx as never,
    ) as Promise<Response>;
  return { passed, send };
}

/** As SDK files send a signed-in call: no headers but the browser's own. */
const simple = (body: unknown) => ({
  method: "POST",
  headers: { Origin: ORIGIN, "Content-Type": "text/plain;charset=UTF-8" },
  body: JSON.stringify(body),
});

describe("a signed-in call sent as a simple request", () => {
  test("reaches the control plane as the request it stands for", async () => {
    const { passed, send } = api();
    const response = await send(
      "posts/one?ifRevision=r1.1&method=PUT",
      simple({ data: { title: "hi" }, token: TOKEN }),
    );
    expect(response.status).toBe(200);
    const [onward] = passed;
    expect(onward.method).toBe("PUT");
    expect(new URL(onward.url).pathname).toBe("/api/data/v1/alice/posts/one");
    expect(new URL(onward.url).search).toBe("?ifRevision=r1.1");
    expect(onward.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(onward.headers.get("origin")).toBe(ORIGIN);
    expect(onward.headers.get("content-type")).toBe("application/json");
    expect(await onward.json()).toEqual({ data: { title: "hi" } });
  });

  test("a read or a delete goes on with no body", async () => {
    const { passed, send } = api();
    await send("posts?fresh=1&method=GET", simple({ token: `m.${TOKEN}` }));
    await send("posts/one?method=DELETE", simple({ token: TOKEN }));
    expect(passed.map((r) => [r.method, r.body, r.url])).toEqual([
      [
        "GET",
        null,
        "http://control-plane.invalid/api/data/v1/alice/posts?fresh=1",
      ],
      [
        "DELETE",
        null,
        "http://control-plane.invalid/api/data/v1/alice/posts/one",
      ],
    ]);
    expect(passed[0].headers.get("authorization")).toBe(`Bearer m.${TOKEN}`);
    expect(passed[0].headers.has("content-type")).toBe(false);
  });

  test("a body at the limit still has room for its token", async () => {
    const { passed, send } = api();
    const data = "x".repeat(MAX_DOCUMENT_BYTES - '{"data":""}'.length);
    expect(JSON.stringify({ data })).toHaveLength(MAX_DOCUMENT_BYTES);
    const response = await send(
      "posts/one?method=PUT",
      simple({ data, token: TOKEN }),
    );
    expect(response.status).toBe(200);
    expect(await passed[0].text()).toBe(JSON.stringify({ data }));
  });

  test.each([
    ["no token", "posts?method=GET", { token: undefined }, 401],
    ["a malformed token", "posts?method=GET", { token: "x" }, 401],
    ["a token that is not a string", "posts?method=GET", { token: 1 }, 401],
    [
      "a method SDK files never send",
      "posts?method=PATCH",
      { token: TOKEN },
      400,
    ],
    ["a body on a read", "posts?method=GET", { token: TOKEN, data: 1 }, 400],
  ])("is refused with %s, and sent nowhere", async (_, path, body, status) => {
    const { passed, send } = api();
    const response = await send(path, simple(body));
    expect(response.status).toBe(status);
    expect(response.headers.get("access-control-allow-origin")).toBeTruthy();
    expect(passed).toEqual([]);
  });

  test("is refused beside an Authorization header", async () => {
    const { passed, send } = api();
    const init = simple({ token: TOKEN });
    const response = await send("posts?method=GET", {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(400);
    expect(passed).toEqual([]);
  });

  test("leaves a request with its token as a header as it was", async () => {
    const { passed, send } = api();
    await send("posts", {
      headers: { Origin: ORIGIN, Authorization: `Bearer ${TOKEN}` },
    });
    expect(passed[0].method).toBe("GET");
    expect(passed[0].headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });
});

/** The lines of a batch's answer, by their place in the batch. */
async function lines(response: Response) {
  const text = await response.text();
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .sort((a, b) => a.i - b.i);
}

describe("queries sent together", () => {
  test("each goes on as it would alone, and is answered on a line", async () => {
    const { passed, send } = api();
    const response = await send(
      "_queries?method=POST",
      simple({
        calls: [{ name: "posts:list", args: { n: 1 } }, { name: "me/x:y" }],
        token: TOKEN,
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    expect(response.headers.get("access-control-allow-origin")).toBeTruthy();
    expect(await lines(response)).toEqual([
      { i: 0, status: 200, body: { ok: true } },
      { i: 1, status: 200, body: { ok: true } },
    ]);
    const sent = await Promise.all(
      passed.map(async (r) => [
        r.method,
        new URL(r.url).pathname,
        r.headers.get("authorization"),
        r.headers.get("origin"),
        await r.json(),
      ]),
    );
    expect(sent.sort()).toEqual(
      [
        [
          "POST",
          "/api/data/v1/alice/_query/posts:list",
          `Bearer ${TOKEN}`,
          ORIGIN,
          { args: { n: 1 } },
        ],
        [
          "POST",
          "/api/data/v1/alice/_query/me/x:y",
          `Bearer ${TOKEN}`,
          ORIGIN,
          { args: null },
        ],
      ].sort(),
    );
  });

  test("a visitor's are answered in the site's object, each with its timing", async () => {
    const { send, visits } = visitorApi();
    const response = await send("_queries", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: JSON.stringify({
        calls: [{ name: "a:one" }, { name: "b:two", args: [2] }],
      }),
    });
    const answered = await lines(response);
    expect(answered.map((line) => [line.i, line.status, line.body])).toEqual([
      [0, 200, { result: "a:one" }],
      [1, 200, { result: "b:two" }],
    ]);
    expect(answered[0].timing).toMatch(/^load;dur=/);
    expect(visits.map((v) => [v.file, v.name, v.args]).sort()).toEqual([
      ["a", "one", null],
      ["b", "two", [2]],
    ]);
  });

  test.each([
    ["no calls", { calls: [] }],
    [
      "too many",
      { calls: Array.from({ length: 21 }, () => ({ name: "a:b" })) },
    ],
    ["a call with no name", { calls: [{ args: 1 }] }],
    ["no list", { calls: "a:b" }],
  ])("is refused with %s", async (_, body) => {
    const { passed, send } = api();
    const response = await send("_queries", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
    expect(passed).toEqual([]);
  });
});

/** The data API with a site's object that answers visitors' calls. */
function visitorApi() {
  const visits: { file: string; name: string; args: unknown }[] = [];
  const stub = {
    visit: async (input: { file: string; name: string; args: unknown }) => {
      visits.push(input);
      return {
        ok: true,
        value: {
          result: `${input.file}:${input.name}`,
          timing: { load: 0, queue: 0, code: 1, sql: 0 },
        },
      };
    },
  };
  const env = {
    SITES: { idFromName: () => ({}), get: () => stub },
    PASSTHROUGH_ORIGIN: "http://control-plane.invalid",
    PASSTHROUGH: {
      fetch: async () => {
        throw new Error("A visitor's query never reaches the control plane.");
      },
    },
    EDGE_CACHE: "off",
  };
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
    passThroughOnException() {},
  };
  const send = (path: string, init: RequestInit) =>
    dataApi(
      new Request(`https://sdk.naru.pub/api/data/v1/alice/${path}`, init),
      env as never,
      ctx as never,
    ) as Promise<Response>;
  return { send, visits };
}
