import type { ErrorCode } from "./site-data/validation";

// What crosses the boundary of a site's Durable Object (site.ts): the
// arguments of its RPC methods and what they answer. The control plane sends
// these as JSON through /v1/sites (operations.ts); website.ts calls `serve`.

/** What the control plane decided about the caller before calling in. */
export type Access = {
  /** The site's owner, signed in to the control panel or through a token. */
  admin: boolean;
  /** Collections a website token may use; null without a token. */
  allowedIds: string[] | null;
  /** No credential at all: a visitor. Only such reads may be cached. */
  anonymous: boolean;
};

export type ExecuteInput = {
  ownerId: string;
  site?: string;
  access: Access;
  path: string[];
  method: string;
  body?: Record<string, unknown>;
  filter?: unknown;
  size?: number;
  sort?: string;
  after?: string;
  includeTotal?: boolean;
  ifVersion?: unknown;
  clientIp?: string;
};

/** What a list read takes beyond the collection it reads. */
export type ListInput = Pick<
  ExecuteInput,
  "filter" | "size" | "sort" | "after" | "includeTotal"
>;

export type Collection = {
  id: string;
  name: string;
  read_access: string;
  write_access: string;
  unique?: string[];
};

/** A document as test-only `export` and `import` carry it; times in ms. */
export type StoredDocument = {
  collection_id: string;
  id: string;
  data: string;
  size_bytes: number;
  version: number;
  created_at: number;
  updated_at: number;
  /** The member who created it, when members wrote collections; else null. */
  created_by: string | null;
};

/**
 * Naru's own tables of a site's object, which a dump carries by name
 * (site-data/dump-format.ts), in the order a restore
 * fills them.
 */
export const DUMP_TABLES = [
  "meta",
  "collections",
  "documents",
  "media_refs",
  "rate_limits",
] as const;
export type Snapshot = {
  ownerId: string | null;
  collections: Collection[];
  documents: StoredDocument[];
  /** Each collection's unique fields, by collection ID. */
  unique?: Record<string, string[]>;
  indexes?: Record<string, string[]>;
  /** The active function revision and its generation, when published. */
  functions?: { revision: string; generation: string | null };
};

/**
 * `details.reason` of a route render the site's object refuses because the
 * site is not served now: its paid status has lapsed or is unconfirmed, or
 * it was never configured (site.ts `render`). Naru's page server answers 404 for it,
 * never the page it serves while the mini is away.
 */
export const ROUTES_OFF = "routes_off";

/**
 * `details.reason` of a call refused because its statement is paused: the
 * runtime stopped it too often (breaker.ts). Naru's page server answers a route's
 * with the refusal itself, not the page it serves while the mini is away.
 */
export const STATEMENT_PAUSED = "statement_paused";

/** Errors cross the RPC boundary as values: a thrown error loses its fields. */
export type Outcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: {
        status: number;
        message: string;
        code?: ErrorCode;
        /** A site function's own JSON for its caller, from ctx.fail. */
        details?: unknown;
        /** The message is a site function's own, from ctx.fail. */
        site?: boolean;
        /** Set when the monthly budget is spent: when it resets, epoch ms. */
        resetsAt?: number;
        /**
         * Whole seconds until the limit that refused this resets, for
         * `Retry-After`; only on refusals whose limit resets at a known time.
         */
        retryAfter?: number;
      };
    };

/**
 * Where a site function's call spent its time in the object, in ms: loading
 * the release's isolate, waiting for the object's turn, the code itself, and
 * the database operations it asked for. Sent as Server-Timing (website.ts).
 * workerd's clocks move only across I/O, so a stretch of pure computation
 * shows up in whichever phase ends with the next I/O.
 */
export type CallTiming = {
  load: number;
  /**
   * Parts of a cold `load`, for a release this process had not loaded:
   * reading its modules from the bucket, then starting its isolate and
   * running their top-level code.
   */
  fetch?: number;
  /** Instead of `fetch`: read from the site's own database (`_naru_code`). */
  read?: number;
  compile?: number;
  queue: number;
  code: number;
  sql: number;
};

/** A Server-Timing header's value for `phases`, in ms. */
export function serverTiming(phases: Record<string, number>) {
  return Object.entries(phases)
    .map(([name, ms]) => `${name};dur=${Math.max(0, ms).toFixed(1)}`)
    .join(", ");
}

/** A request the object answers itself, at the edge, for a visitor. */
export type ServeInput = Omit<ExecuteInput, "ownerId" | "access">;
/** Answered, or to be sent on to the control plane. */
export type Served =
  { pass: true } | { pass?: undefined; result: unknown; publicRead: boolean };

/**
 * What the control plane keeps current in the object of each site with the
 * database feature, so the edge knows when it may answer the site's visitors.
 * It never refuses on paid status itself: past these dates, the control plane
 * decides.
 */
export type EdgeConfiguration = {
  ownerId: string;
  /** When the site's database feature ends, epoch ms; null never. */
  entitledUntil: number | null;
  /**
   * Until when that is known to be current, epoch ms: the control plane
   * renews it on every sync. Past it the object answers no visitor and the
   * control plane decides, so a revoked feature or a stopped sync is never
   * served from a stale date.
   */
  confirmedUntil: number;
  /** A budget other than the Worker's default; null restores the default. */
  monthlyRequests?: number | null;
  /** Rows a minute other than the Worker's default; null restores it. */
  rowsPerMinute?: number | null;
  /** Site code's time a minute (ms) other than the default; null restores it. */
  callMsPerMinute?: number | null;
};

export type Usage = { documents: number; bytes: number };
/**
 * A month's member and visitor requests against the site's budget, by kind,
 * with the rows they read (`rows`) and the requests each limit refused
 * (`limited:<limit>`).
 */
export type MonthRequests = {
  used: number;
  limit: number;
  resetsAt: number;
  kinds: Record<string, number>;
};
/**
 * One hour of a site's member and visitor requests (UTC), for its owner's
 * graph: the month's kinds (`visitor_read`, `member_query`, `rows`,
 * `limited:<limit>` …) counted in that hour, and `busiest_minute`, the most
 * rows any one calendar minute of it read.
 */
export type UsageHour = { hour: number; counts: Record<string, number> };
/**
 * The last days' hours that had requests, oldest first, and the limits a
 * minute they meet: rows, and the site code's time.
 */
export type HourlyUsage = {
  rowsPerMinute: number;
  callMsPerMinute: number;
  hours: UsageHour[];
};
