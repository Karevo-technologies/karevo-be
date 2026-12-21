import { createHash } from 'crypto';
import { bearerToken } from '../auth/realm';

/** What the rate limiter reads from a token whose signature and expiry were checked. */
export interface TokenClaims {
  sub: string;
  typ: string;
}

/** A token's claims when it is a valid token signed by this API, else null. */
export type TokenVerifier = (token: string) => TokenClaims | null;

/** The parts of an Express request the rate limiter reads. */
export interface RateLimitedRequest {
  path?: string;
  headers?: Record<string, unknown>;
  body?: unknown;
  cookies?: Record<string, unknown>;
}

/** Access tokens, by the realm whose account they name. */
const ACCESS_TOKENS = new Map([
  ['access', 'user'],
  ['org_access', 'org'],
  ['admin_access', 'admin'],
]);
/** Sign-in challenges (email code, 2FA), by the realm of the account signing in. */
const CHALLENGE_TOKENS = new Map([
  ['email', 'user'],
  ['2fa', 'user'],
  ['admin_2fa', 'admin'],
  ['org_2fa', 'org'],
]);

/** Each realm's refresh cookie holds "<session id>.<secret>" and is only sent to that realm's auth routes. */
const REFRESH_COOKIES = ['karevo_rt', 'karevo_org_rt', 'karevo_admin_rt'];
const SESSION_ROUTE = /\/auth\/(refresh|logout)$/;
const SESSION_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\./i;

/**
 * Who a request counts against (docs/DECISIONS.md, D-09), most specific first:
 *
 * 1. A valid access token: that account, so signed-in people never share a limit.
 * 2. A valid sign-in challenge (email code, 2FA): the account signing in.
 * 3. An email address in the body (login, sign-up, forgotten password): that
 *    address with the IP, so people signing in at the same time don't share a
 *    limit and nobody elsewhere can use up yours.
 * 4. A one-time token in the body (password reset, invites): that token.
 * 5. Refreshing or ending a session: that session.
 * 6. Anything else: the IP.
 *
 * Behind Render's and Vercel's proxies the IP is a proxy's, shared by many
 * people, so it decides only when nothing else does. Accounts come only from
 * signed tokens, so nobody can spend another person's limit. Varying an email
 * address or a one-time token only earns a fresh limit of one's own; the
 * per-address limits on emails (email-codes.ts, password reset) still apply.
 */
export function rateLimitKey(req: RateLimitedRequest, ip: string, verify: TokenVerifier): string {
  const authorization = req.headers?.authorization;
  const account = realmKey(bearerToken(typeof authorization === 'string' ? authorization : undefined), ACCESS_TOKENS, verify);
  if (account) return account;

  const body = (req.body !== null && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const challenge = realmKey(body.challengeToken, CHALLENGE_TOKENS, verify);
  if (challenge) return challenge;

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (email) return `${ip}|email:${email.slice(0, 320)}`;

  if (typeof body.token === 'string' && body.token) return `token:${sha256(body.token)}`;

  if (SESSION_ROUTE.test(req.path ?? '')) {
    for (const name of REFRESH_COOKIES) {
      const cookie = req.cookies?.[name];
      const sessionId = typeof cookie === 'string' ? SESSION_ID.exec(cookie)?.[1] : undefined;
      if (sessionId) return `session:${sessionId.toLowerCase()}`;
    }
  }

  return ip;
}

/** `<realm>:<account id>` for a valid token of one of `types`, else null. */
function realmKey(token: unknown, types: Map<string, string>, verify: TokenVerifier): string | null {
  if (typeof token !== 'string' || !token) return null;
  const claims = verify(token);
  const realm = claims ? types.get(claims.typ) : undefined;
  return realm && claims?.sub ? `${realm}:${claims.sub}` : null;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
