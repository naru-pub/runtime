// What site code and its callers may do, in one place: the runtime enforces
// them (functions.ts, sql.ts, site.ts), and the control plane's /admin/limits
// shows how close sites come to each (docs/todo/site-code-limits.md). Plain
// numbers, importable outside workerd. The isolate's own CPU (50 ms a call)
// and heap (64 MiB) are the launch agents' (NARU_DYNAMIC_CPU_MS,
// NARU_DYNAMIC_HEAP_MB in infra), and one SQLite step's 3 s is
// WORKERD_SQLITE_STATEMENT_TIMEOUT_MS.

// Per call (functions.ts).
/** A call's time from start to answer, its ctx operations included. */
export const CALL_TIME_MS = 2000;
/**
 * The object's time a call's ctx operations may take in all, in ms: what
 * its statements cost, which a count of them cannot say (100 indexed lookups
 * take about 2 ms, three table scans can take 150). Checked after each
 * operation, so one statement may pass it; the runtime's step budget bounds
 * that one.
 */
export const MAX_OBJECT_MS = 200;
/**
 * Database operations a call may make, writes included: a guard against
 * runaway loops of near-free ones, whose RPCs MAX_OBJECT_MS does not see.
 */
export const MAX_OPERATIONS = 1000;

/**
 * Password hashes and checks a call may make (ctx.passwords): each is a few
 * milliseconds of the object's time.
 */
export const MAX_PASSWORD_OPERATIONS = 3;

// Per call, rows (sql.ts).
/**
 * Rows a call's statements may read in all: about 200 ms of a simple scan,
 * as MAX_OBJECT_MS is, but the same verdict for the same call every time.
 * Counted from each statement's cursor once it has finished (site.ts), so it
 * fails the call after the statement that passes it, never part way.
 */
export const MAX_ROWS_READ = 2_000_000;

// A minute (site.ts).
/** Statements the owner's console may run in a minute (ownerQuery). */
export const OWNER_QUERIES_PER_MINUTE = 30;
/**
 * Mutations a member may make a minute: enough for a page that saves as it
 * goes (a file in parts, a game's moves), as many as a member's reads. What
 * keeps a site from slowing the others is its rows and call time a minute,
 * which every call counts against. 120 stopped a file sent in 64 KiB parts
 * (2026-11-30).
 */
export const MEMBER_CALLS_PER_MINUTE = 600;
/** Mutations visitors may make a minute: per address, and for the whole site. */
export const VISITOR_CALLS = { address: 60, site: 600 };
/**
 * Rows SQLite may read a minute for a site's members and visitors: about 5 s
 * of the one thread every site shares, so a site whose queries scan (contains
 * over 100,000 documents, totals of big boards) slows itself, not the others.
 * The owner is never refused.
 */
export const ROWS_PER_MINUTE = 5_000_000;
/**
 * Time a minute the site's code may take for its members and visitors: each
 * call from start to answer, the site code's CPU and its ctx operations
 * alike (6 s, a tenth of the shard's one thread). Rows a minute misses code
 * that works without reading: 600 calls of 50 ms CPU each read nothing and
 * take half the thread. A call's time includes what other sites ran while
 * it waited, so the limit bites sooner on a busy shard, which is when it
 * matters. The owner is never refused.
 */
export const CALL_MS_PER_MINUTE = 6_000;
/** Reads a minute by one address or member; see limitReader. */
export const READS_PER_MINUTE = 600;
/**
 * Live connections a minute (limitConnects): a member's, and an address's
 * (visitors behind one address, a school's or a carrier's, share it). A site
 * whose every page subscribes opens one a page: 20 for a member refused a
 * reader moving quickly through outrider's pages (2026-11-30), so members
 * get an address's 60, still far below a page that reconnects in a loop.
 */
export const LIVE_CONNECTS = { member: 60, address: 60 };
/** Live connections one site's object holds at once. */
export const MAX_LIVE_CONNECTIONS = 1000;
