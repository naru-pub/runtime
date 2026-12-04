import { parseFilterQuery } from "./site-data/filters";
import {
  CALLS,
  PUBLIC_READ_CACHE,
  publicResult,
  websiteCondition,
  websiteHeaders,
} from "./site-data/protocol";
import {
  DataError,
  functionReference,
  jsonBody,
  MAX_DOCUMENT_BYTES,
  NAME,
  protocolError,
  refusalResponse,
  secondsUntil,
  withRetryAfter,
} from "./site-data/validation";
import type { SiteData } from "./site";
import { interruptedCall } from "./sql";
import { admit, breakers, settle, type CallIdentity } from "./breaker";
import { OWNER_TICKET, verifyLiveTicket } from "./site-data/live-ticket";
import { tokenDigest } from "./site-data/member-grants";
import type { CallTiming, Outcome, Served } from "./types";
import { serverTiming } from "./types";

/**
 * How long a visitor's browser waits for a call (naru.js's
 * REQUEST_TIMEOUT_MS): the site's object does not run one whose turn comes
 * later (site.ts `callerGone`).
 */
const VISITOR_WAIT_MS = 15_000;

// The public data API, sdk.naru.pub/api/data/v1/<site>/..., answered by
// workerd on Naru's servers and in naru-dev (dev.ts), where site
// databases live; the Worker on Cloudflare has none and never routes here.
// A visitor's request is answered from the site's object instead of going on
// to the control plane, and so is a member's query or mutation while the
// control plane's grant for their token holds (member-grants.ts). Whatever
// needs the control plane is sent on to it unchanged: requests with an owner
// token (sign-in scope and renewal live in PostgreSQL), media (`_files`),
// batches (owner only), members' other requests and their calls without a
// grant, and any request the object will not answer, such as a site whose
// paid status it has not had confirmed.
//
// The answer is the control plane's (http.ts), from the same protocol module:
// same headers, same caching, same errors.

export interface WebsiteEnv {
  SITES: DurableObjectNamespace<SiteData>;
  /** Shared with the control plane, which signs members' live tickets. */
  EDGE_WORKER_SECRET?: string;
  /**
   * Where requests are sent on, instead of the request's own URL: the control
   * plane beside workerd on Naru's servers, and in tests.
   */
  PASSTHROUGH_ORIGIN?: string;
  /**
   * How requests for PASSTHROUGH_ORIGIN go, where the Worker's own fetch may
   * not reach it: on the mini, whose shards reach only the internet.
   */
  PASSTHROUGH?: Fetcher;
  /**
   * "off" where there is no edge cache (workerd on the mini): visitors' reads
   * are then answered by the object each time, which is local there.
   */
  EDGE_CACHE?: string;
  /**
   * The runtime's step budget for one SQLite statement, in ms, where it has
   * one (Naru's own workerd build), for saying so when it stops one.
   */
  SQLITE_STATEMENT_TIMEOUT_MS?: string;
}

const METHODS = ["GET", "POST", "PUT", "DELETE"];

/** An owner's token, or a member's ("m."), as the control plane takes it. */
const TOKEN = /^(?:m\.)?[A-Za-z0-9_-]{43}$/;

/**
 * A signed-in call as SDK files send it to stay a "simple" request, with no
 * CORS preflight: a POST naming its method in `?method=`, with its token in
 * its JSON body beside what the body would otherwise be. Turned back into the
 * request it stands for, with the token as its Authorization header, before
 * anything else sees it, so everything after (the control plane included)
 * answers it as it answered the header. A token is not ambient, as a cookie
 * is: a page that could send one could already send the header. Its Origin is
 * kept, which an owner's token is checked against.
 */
async function signedIn(request: Request): Promise<Request> {
  const url = new URL(request.url);
  const method = url.searchParams.get("method");
  if (request.method !== "POST" || method === null) return request;
  if (!METHODS.includes(method) || request.headers.has("authorization"))
    throw new DataError(400, "Invalid signed-in request.");
  const { token, ...body } = await jsonBody(request, {
    text: true,
    // The token and its key, beside a body at the limit.
    limit: MAX_DOCUMENT_BYTES + 128,
  });
  if (typeof token !== "string" || !TOKEN.test(token))
    throw new DataError(401, "Invalid sign-in token.");
  const bodied = method === "POST" || method === "PUT";
  if (!bodied && Object.keys(body).length)
    throw new DataError(400, `A ${method} has no body.`);
  url.searchParams.delete("method");
  const headers = new Headers(request.headers);
  headers.set("Authorization", `Bearer ${token}`);
  headers.delete("Content-Length");
  if (bodied) headers.set("Content-Type", "application/json");
  else headers.delete("Content-Type");
  return new Request(url, {
    method,
    headers,
    body: bodied ? JSON.stringify(body) : null,
  });
}

// Sites whose monthly budget is spent, until it resets, so that refusing them
// costs this isolate a map lookup rather than the object a request.
const spent = new Map<string, { until: number; message: string }>();

/**
 * Opens a live connection for live queries: a visitor's, or with a member's
 * `ticket`, that member's, whose queries run as them. Refusals are plain
 * HTTP, before any WebSocket opens.
 */
async function live(request: Request, env: WebsiteEnv, site: string) {
  const url = new URL(request.url);
  if (!NAME.test(site)) return new Response("Not found.", { status: 404 });
  const ticket = url.searchParams.get("ticket");
  let member: string | null = null;
  if (ticket !== null) {
    member = env.EDGE_WORKER_SECRET
      ? await verifyLiveTicket(env.EDGE_WORKER_SECRET, site, ticket)
      : null;
    if (!member)
      return new Response("The live ticket is invalid or expired.", {
        status: 401,
      });
  }
  const stub = env.SITES.get(env.SITES.idFromName(site));
  return stub.fetch(
    new Request("https://site.invalid/_live", {
      headers: {
        Upgrade: "websocket",
        // For the connection's live queries: whose site, and whose address
        // a visitor's are limited by.
        "X-Naru-Site": site,
        "X-Naru-Client-Ip": request.headers.get("cf-connecting-ip") ?? "",
        // Its statements the runtime stopped too often (breaker.ts).
        "X-Naru-Paused": JSON.stringify(breakers.paused(site, Date.now())),
        ...(member === OWNER_TICKET
          ? { "X-Naru-Owner": "1" }
          : member
            ? { "X-Naru-Member": member }
            : {}),
      },
    }),
  );
}

// A member's token, as the control plane accepts one (http.ts).
const MEMBER_BEARER = /^bearer (m\.[A-Za-z0-9_-]{43})$/i;

/** The member token a request carries, or null for any other. */
function memberToken(request: Request) {
  const match = MEMBER_BEARER.exec(request.headers.get("authorization") ?? "");
  return match && match[1].startsWith("m.") ? match[1] : null;
}

/**
 * Runs a visitor's query or mutation in the site's object, or with `member`
 * (their token), a member's. What the object will not answer, such as a
 * site whose paid status it has not had confirmed or a member's token it
 * holds no grant for, goes on to the control plane.
 */
async function visit(
  request: Request,
  env: WebsiteEnv,
  ctx: Pick<ExecutionContext, "waitUntil">,
  site: string,
  path: string[],
  headers: Record<string, string>,
  member?: string,
) {
  const original = request.clone();
  try {
    const { file, fn } = functionReference(path.slice(1).join("/"));
    const body = await jsonBody(request, { text: true });
    const kind = CALLS[path[0]];
    const call: CallIdentity = { kind, file, name: fn };
    // Refused here when the whole function is paused (breaker.ts).
    const { paused, refusal } = admit(site, call);
    if (refusal) return refusalResponse(refusal, headers);
    const stub = env.SITES.get(env.SITES.idFromName(site));
    let outcome: Outcome<
      | { pass: true }
      | { pass?: undefined; result: unknown; timing?: CallTiming }
    >;
    const sent = performance.now();
    try {
      outcome = (await stub.visit({
        site,
        kind,
        file,
        name: fn,
        args: body?.args ?? null,
        clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
        ...(member
          ? {
              bearer: {
                token: await tokenDigest(member),
                origin: request.headers.get("origin"),
              },
            }
          : {}),
        paused,
        deadline: Date.now() + VISITOR_WAIT_MS,
      })) as typeof outcome;
    } catch (error) {
      settle(env.SITES, ctx, site, call, error);
      throw error;
    }
    settle(env.SITES, ctx, site, call);
    if (!outcome.ok) return refusalResponse(outcome.error, headers);
    if (outcome.value.pass) return passThrough(original, env);
    const { result, timing } = outcome.value;
    return Response.json(
      { result },
      {
        headers: {
          ...headers,
          // The object's phases, and the whole call to it.
          "Server-Timing": serverTiming({
            ...timing,
            object: performance.now() - sent,
          }),
        },
      },
    );
  } catch (error) {
    if (error instanceof DataError) return refusalResponse(error, headers);
    // A write of the site's code the runtime stopped, which reset the object.
    const stopped = interruptedCall(error, env, "site");
    if (stopped) return refusalResponse(stopped, headers);
    console.error("A visitor's or member's call failed", error);
    return protocolError(500, "Function call failed.", undefined, headers);
  }
}

// A page's queries made together (SDK files batch them): at most this many
// in one request, whose body holds them all.
export const MAX_BATCH = 20;
const MAX_BATCH_BYTES = 256 * 1024;

/**
 * Queries an SDK file sent together, as `{ calls: [{ name, args }] }`: each
 * runs as it would alone, through `website` (a visitor's or member's here,
 * any other sent on to the control plane, each limited and counted as one
 * call), and is answered as soon as it is done, as one NDJSON line,
 * `{ i, status, body, timing }`: its place in `calls`, and the status, JSON
 * and Server-Timing it would have had alone. A slow query does not hold
 * back the others' answers.
 */
async function batch(
  request: Request,
  env: WebsiteEnv,
  ctx: ExecutionContext,
  site: string,
  headers: Record<string, string>,
) {
  let calls: { name: string; args?: unknown }[];
  try {
    const body = (await jsonBody(request, {
      text: true,
      limit: MAX_BATCH_BYTES,
    })) as { calls?: unknown } | null;
    const list = body?.calls;
    if (
      !Array.isArray(list) ||
      !list.length ||
      list.length > MAX_BATCH ||
      list.some(
        (call) =>
          !call || typeof call !== "object" || typeof call.name !== "string",
      )
    )
      throw new DataError(
        400,
        `A batch is 1 to ${MAX_BATCH} queries, each with a name.`,
      );
    calls = list;
  } catch (error) {
    if (error instanceof DataError)
      return protocolError(error.status, error.message, error.code, headers);
    throw error;
  }
  // Each query as the request it would have been: the batch's own headers
  // (its token, origin and address), with its own body.
  const forwarded = new Headers(request.headers);
  forwarded.delete("content-length");
  forwarded.set("content-type", "application/json");
  const origin = new URL(request.url).origin;
  const answer = async (call: (typeof calls)[number]) => {
    const parts = call.name.split("/");
    try {
      return await website(
        new Request(
          `${origin}/api/data/v1/${encodeURIComponent(site)}/_query/${parts
            .map((part) => encodeURIComponent(part).replace(/%3A/g, ":"))
            .join("/")}`,
          {
            method: "POST",
            headers: forwarded,
            body: JSON.stringify({ args: call.args ?? null }),
          },
        ),
        env,
        ctx,
        site,
        ["_query", ...parts],
      );
    } catch (error) {
      console.error("A batched query failed", error);
      return protocolError(500, "Function call failed.", undefined, headers);
    }
  };
  const { readable, writable } = new TransformStream<Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  ctx.waitUntil(
    Promise.all(
      calls.map(async (call, i) => {
        const response = await answer(call);
        const line = {
          i,
          status: response.status,
          body: await response.json().catch(() => null),
          timing: response.headers.get("server-timing") ?? undefined,
        };
        await writer.write(encoder.encode(`${JSON.stringify(line)}\n`));
      }),
    )
      .finally(() => writer.close())
      // The page went away: its answers are no one's.
      .catch(() => {}),
  );
  return new Response(readable, {
    headers: {
      ...headers,
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-store",
    },
  });
}

/** Sends the request to the control plane, the origin behind this route. */
function passThrough(request: Request, env: WebsiteEnv) {
  if (!env.PASSTHROUGH_ORIGIN) return fetch(request);
  const url = new URL(request.url);
  const onward = new Request(
    new URL(url.pathname + url.search, env.PASSTHROUGH_ORIGIN),
    request,
  );
  return env.PASSTHROUGH ? env.PASSTHROUGH.fetch(onward) : fetch(onward);
}

const ROUTE = /^\/api\/data\/v1\/([^/]+)(?:\/(.*))?$/;

/** A data API request's answer, or null for any other path. */
export function dataApi(
  request: Request,
  env: WebsiteEnv,
  ctx: ExecutionContext,
): Promise<Response> | null {
  const route = ROUTE.exec(new URL(request.url).pathname);
  if (!route) return null;
  return website(
    request,
    env,
    ctx,
    decodeURIComponent(route[1]),
    (route[2] ?? "")
      .split("/")
      .filter(Boolean)
      .map((part) => decodeURIComponent(part)),
  );
}

export async function website(
  request: Request,
  env: WebsiteEnv,
  ctx: ExecutionContext,
  site: string,
  path: string[],
): Promise<Response> {
  if (request.method === "OPTIONS")
    return new Response(null, {
      status: 204,
      headers: websiteHeaders(request),
    });
  try {
    request = await signedIn(request);
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    return protocolError(
      error.status,
      error.message,
      error.code,
      websiteHeaders(request),
    );
  }
  const headers = websiteHeaders(request);
  // A live connection: opened here, held by the site's object. Asking for a
  // member's ticket (POST, with their token) goes to the control plane below.
  if (
    path[0] === "_live" &&
    path.length === 1 &&
    request.headers.get("Upgrade")?.toLowerCase() === "websocket"
  )
    return live(request, env, site);
  if (path[0] === "_queries" && path.length === 1 && request.method === "POST")
    return NAME.test(site)
      ? batch(request, env, ctx, site, headers)
      : protocolError(404, "Not found.", undefined, headers);
  // A visitor's query or mutation: answered here, like a visitor's read;
  // and a member's, while their token's grant holds.
  if (
    Object.hasOwn(CALLS, path[0]) &&
    request.method === "POST" &&
    NAME.test(site)
  ) {
    if (!request.headers.has("authorization"))
      return visit(request, env, ctx, site, path, headers);
    const member = memberToken(request);
    if (member) return visit(request, env, ctx, site, path, headers, member);
  }
  if (
    !NAME.test(site) ||
    request.headers.has("authorization") ||
    !path.length ||
    path[0] === "_files" ||
    path[0] === "_batch" ||
    Object.hasOwn(CALLS, path[0]) ||
    !METHODS.includes(request.method)
  )
    return passThrough(request, env);
  const refusal = spent.get(site);
  if (refusal && Date.now() < refusal.until)
    return protocolError(
      429,
      refusal.message,
      "RATE_LIMITED",
      withRetryAfter(headers, secondsUntil(refusal.until)),
    );

  const url = new URL(request.url);
  const fresh = url.searchParams.get("fresh") === "1";
  const cache =
    env.EDGE_CACHE === "off"
      ? null
      : (caches as unknown as { default: Cache }).default;
  if (cache && request.method === "GET" && !fresh) {
    const hit = await cache.match(request);
    if (hit) {
      // Stored with a cacheable lifetime; sent with the public one.
      const response = new Response(hit.body, hit);
      response.headers.set("Cache-Control", PUBLIC_READ_CACHE);
      return response;
    }
  }
  // Kept whole in case the object hands the request back.
  const original = request.method === "GET" ? request : request.clone();
  try {
    const body = ["POST", "PUT"].includes(request.method)
      ? await jsonBody(request, { text: true })
      : undefined;
    const stub = env.SITES.get(env.SITES.idFromName(site));
    const outcome = (await stub.serve({
      path,
      method: request.method,
      site,
      body,
      filter: parseFilterQuery(url.searchParams.get("filter")),
      includeTotal: url.searchParams.get("includeTotal") === "1",
      ifVersion: websiteCondition(url),
      sort: url.searchParams.get("sort") ?? undefined,
      after: url.searchParams.get("after") ?? undefined,
      size: url.searchParams.has("size")
        ? Number(url.searchParams.get("size"))
        : undefined,
      // Set by Cloudflare at the edge, so it can be trusted here.
      clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
    })) as Outcome<Served>;
    if (!outcome.ok) {
      const { status, message, code, resetsAt, retryAfter } = outcome.error;
      if (resetsAt) spent.set(site, { until: resetsAt, message });
      return protocolError(
        status,
        message,
        code,
        withRetryAfter(headers, retryAfter),
      );
    }
    if (outcome.value.pass) return passThrough(original, env);
    const { result, publicRead } = outcome.value;
    const cacheable = publicRead && !fresh;
    const response = Response.json(publicResult(result), {
      status: request.method === "POST" ? 201 : 200,
      headers: {
        ...headers,
        ...(cacheable ? { "Cache-Control": PUBLIC_READ_CACHE } : {}),
      },
    });
    if (cache && cacheable && request.method === "GET") {
      // The Cache API keeps a response for its max-age, which the public
      // header sets to 0 for browsers; store it with the shared lifetime.
      const stored = response.clone();
      const copy = new Response(stored.body, stored);
      copy.headers.set("Cache-Control", "public, max-age=10");
      ctx.waitUntil(cache.put(request, copy));
    }
    return response;
  } catch (error) {
    if (error instanceof DataError)
      return protocolError(
        error.status,
        error.message,
        error.code,
        withRetryAfter(headers, error.retryAfter),
      );
    // Naru's own write, stopped by the runtime, which reset the object.
    const stopped = interruptedCall(error, env, "naru");
    if (stopped) return refusalResponse(stopped, headers);
    console.error("Site database request failed", error);
    return protocolError(500, "Database request failed.", undefined, headers);
  }
}
