// Members' tokens the control plane has just vouched for, held in a site's
// object so that its next calls are answered there (website.ts) instead of
// each going to the control plane, which checks the token in PostgreSQL.
//
// A grant is made only by the control plane, when it answers a member's call
// itself (the `grant` of the object's `call`), and lasts at most a minute from
// its check: a member whose calls keep coming sends one a minute to the
// control plane, which renews the token there (the SDK reads the expiry from
// that answer) and checks again everything a token rests on: the Naru
// session, the account, the site's origin, a supporter plan the site asks
// for. What ends access on purpose ends the grant at once: signing out (its
// token), a ban, approval taken back or leaving (`disconnect`, the member's
// tokens), and a site coming to require a plan (all of them). A grant checked
// before such an end but arriving after it is not taken. The object's memory
// is all it lives in; one that restarts asks the control plane again.
//
// Tokens are held as their digest, as PostgreSQL holds them.

/** How long a grant answers a member's calls without the control plane. */
export const MEMBER_GRANT_MS = 60_000;
/** More grants than this and the object drops the expired, then the oldest. */
const MAX_GRANTS = 5_000;

/** A member token's digest: SHA-256, base64url, as the control plane's. */
export async function tokenDigest(token: string) {
  const hash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  );
  return btoa(String.fromCharCode(...hash))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export type MemberGrant = {
  /** The token's digest. */
  token: string;
  member: string;
  /** The page origin the token was issued to; calls must come from it. */
  origin: string;
  /** Epoch ms: no later than the token's expiry and its Naru session's. */
  until: number;
  /** Epoch ms: when the control plane checked the token. */
  checked: number;
};

type Held = { member: string; origin: string; until: number };

export class MemberGrants {
  private grants = new Map<string, Held>();
  // When grants were last ended, for a grant checked before then that
  // arrives after: by token, by member, and all of them.
  private endedTokens = new Map<string, number>();
  private endedMembers = new Map<string, number>();
  private endedAll = -Infinity;

  put(grant: MemberGrant, now = Date.now()) {
    const checked = Math.min(grant.checked, now);
    const until = Math.min(grant.until, checked + MEMBER_GRANT_MS);
    if (
      until <= now ||
      checked <= this.endedAll ||
      checked <= (this.endedTokens.get(grant.token) ?? -Infinity) ||
      checked <= (this.endedMembers.get(grant.member) ?? -Infinity)
    )
      return;
    this.grants.delete(grant.token);
    if (this.grants.size >= MAX_GRANTS) {
      for (const [token, held] of this.grants)
        if (held.until <= now) this.grants.delete(token);
      // Oldest first: a Map keeps insertion order.
      for (const token of this.grants.keys()) {
        if (this.grants.size < MAX_GRANTS) break;
        this.grants.delete(token);
      }
    }
    this.grants.set(grant.token, {
      member: grant.member,
      origin: grant.origin,
      until,
    });
  }

  /** The member a token's digest is granted for, from `origin`, or null. */
  member(token: string, origin: string | null, now = Date.now()) {
    const held = this.grants.get(token);
    if (!held) return null;
    if (held.until <= now) {
      this.grants.delete(token);
      return null;
    }
    return held.origin === origin ? held.member : null;
  }

  /** Ends one token's grant, a member's, or, with neither, every grant. */
  forget(which: { token?: string; member?: string } = {}, now = Date.now()) {
    this.prune(now);
    if (which.token !== undefined) {
      this.grants.delete(which.token);
      this.endedTokens.set(which.token, now);
    } else if (which.member !== undefined) {
      for (const [token, held] of this.grants)
        if (held.member === which.member) this.grants.delete(token);
      this.endedMembers.set(which.member, now);
    } else {
      this.grants.clear();
      this.endedAll = now;
    }
  }

  /** Ends older than a grant's life matter to no grant still arriving. */
  private prune(now: number) {
    for (const ended of [this.endedTokens, this.endedMembers])
      for (const [key, at] of ended)
        if (at < now - MEMBER_GRANT_MS) ended.delete(key);
  }

  get size() {
    return this.grants.size;
  }
}
