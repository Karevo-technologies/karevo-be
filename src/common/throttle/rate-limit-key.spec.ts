import { rateLimitKey, TokenClaims, TokenVerifier } from './rate-limit-key';

const IP = '10.0.0.1';
const SESSION = '6f7c1d1e-0000-4000-8000-0000000000aa';

/** Stands in for signature checks: only tokens listed here are valid. */
function verifier(valid: Record<string, TokenClaims>): TokenVerifier {
  return (token) => valid[token] ?? null;
}

const tokens = verifier({
  'user-access': { sub: 'u1', typ: 'access' },
  'org-access': { sub: 'm1', typ: 'org_access' },
  'admin-access': { sub: 'a1', typ: 'admin_access' },
  'email-challenge': { sub: 'u1', typ: 'email' },
  '2fa-challenge': { sub: 'u2', typ: '2fa' },
  'admin-challenge': { sub: 'a1', typ: 'admin_2fa' },
});

const key = (req: Parameters<typeof rateLimitKey>[0]) => rateLimitKey(req, IP, tokens);
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('rateLimitKey', () => {
  it('counts a signed-in caller against their account, in their realm', () => {
    expect(key({ headers: bearer('user-access') })).toBe('user:u1');
    expect(key({ headers: bearer('org-access') })).toBe('org:m1');
    expect(key({ headers: bearer('admin-access') })).toBe('admin:a1');
  });

  it('prefers the account to anything in the body', () => {
    expect(key({ headers: bearer('user-access'), body: { email: 'invitee@example.com', token: 't' } })).toBe('user:u1');
  });

  it('falls back to the IP for a token it cannot verify', () => {
    expect(key({ headers: bearer('forged') })).toBe(IP);
    expect(key({ headers: { authorization: 'Basic user-access' } })).toBe(IP);
  });

  it('never treats a sign-in challenge as an access token, or the other way round', () => {
    expect(key({ headers: bearer('email-challenge') })).toBe(IP);
    expect(key({ body: { challengeToken: 'user-access' } })).toBe(IP);
  });

  it('counts a sign-in challenge against the account signing in', () => {
    expect(key({ body: { challengeToken: 'email-challenge', code: '123456' } })).toBe('user:u1');
    expect(key({ body: { challengeToken: '2fa-challenge', code: '123456' } })).toBe('user:u2');
    expect(key({ body: { challengeToken: 'admin-challenge', code: '123456' } })).toBe('admin:a1');
  });

  it('counts an email address with the IP, ignoring case and spaces', () => {
    expect(key({ body: { email: '  Ada@Example.com ' } })).toBe(`${IP}|email:ada@example.com`);
    expect(key({ body: { email: 'ada@example.com' } })).not.toBe(key({ body: { email: 'bob@example.com' } }));
    expect(rateLimitKey({ body: { email: 'ada@example.com' } }, '10.0.0.2', tokens)).not.toBe(key({ body: { email: 'ada@example.com' } }));
  });

  it('ignores an email that is not a non-empty string', () => {
    expect(key({ body: { email: '   ' } })).toBe(IP);
    expect(key({ body: { email: ['ada@example.com'] } })).toBe(IP);
  });

  it('counts a one-time token by its hash, never the token itself', () => {
    const reset = key({ body: { token: 'reset-token-secret', password: 'x' } });
    expect(reset).toMatch(/^token:[0-9a-f]{64}$/);
    expect(reset).not.toContain('reset-token-secret');
    expect(key({ body: { token: 'reset-token-secret' } })).toBe(reset);
    expect(key({ body: { token: 'another-token' } })).not.toBe(reset);
  });

  it('counts refreshing or ending a session against that session, in every realm', () => {
    expect(key({ path: '/api/v1/auth/refresh', cookies: { karevo_rt: `${SESSION}.secret` } })).toBe(`session:${SESSION}`);
    expect(key({ path: '/api/v1/org/auth/refresh', cookies: { karevo_org_rt: `${SESSION.toUpperCase()}.s` } })).toBe(`session:${SESSION}`);
    expect(key({ path: '/api/v1/admin/auth/logout', cookies: { karevo_admin_rt: `${SESSION}.s` } })).toBe(`session:${SESSION}`);
  });

  it('uses the refresh cookie only on the routes that refresh or end a session', () => {
    expect(key({ path: '/api/v1/auth/google', cookies: { karevo_rt: `${SESSION}.secret` } })).toBe(IP);
  });

  it('ignores a refresh cookie that does not start with a session id', () => {
    expect(key({ path: '/api/v1/auth/refresh', cookies: { karevo_rt: 'garbage' } })).toBe(IP);
    expect(key({ path: '/api/v1/auth/refresh', cookies: { karevo_rt: `${SESSION}-and-more.secret` } })).toBe(IP);
  });

  it('falls back to the IP when nothing else tells callers apart', () => {
    expect(key({ path: '/api/v1/auth/google', body: { code: 'from-google' } })).toBe(IP);
    expect(key({})).toBe(IP);
    expect(key({ body: 'not an object' })).toBe(IP);
  });
});
