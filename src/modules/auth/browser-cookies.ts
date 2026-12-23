import { randomBytes } from 'crypto';
import { CookieOptions, Request, Response } from 'express';

/** Random and httpOnly, holding nothing else: tells a browser that signed in before from a new one (D-45). */
export const DEVICE_COOKIE = 'karevo_dev';
/** One-time nonce for Sign in with Apple, for 10 minutes. */
export const APPLE_NONCE_COOKIE = 'karevo_an';

const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN = /^[A-Za-z0-9_-]{32,64}$/;

const options = (secure: boolean, path: string, maxAge?: number): CookieOptions => ({
  httpOnly: true,
  secure,
  sameSite: 'strict',
  path,
  maxAge,
});

function read(req: Request, name: string): string | undefined {
  const value: unknown = req.cookies?.[name];
  return typeof value === 'string' && TOKEN.test(value) ? value : undefined;
}

/** This browser's device token, made now if it has none. Every sign-in renews the cookie (browsers cap it at 400 days). */
export function deviceToken(req: Request, res: Response, secure: boolean): string {
  const token = read(req, DEVICE_COOKIE) ?? randomBytes(32).toString('base64url');
  res.cookie(DEVICE_COOKIE, token, options(secure, '/api/v1/auth', 400 * DAY_MS));
  return token;
}

/** A fresh nonce for Apple's sign-in popup, kept in this browser for 10 minutes. */
export function issueAppleNonce(res: Response, secure: boolean): string {
  const nonce = randomBytes(32).toString('base64url');
  // Under /api/v1, not only /auth: confirming a change on an account made with Apple (/me/...) uses it too.
  res.cookie(APPLE_NONCE_COOKIE, nonce, options(secure, '/api/v1', 10 * 60 * 1000));
  return nonce;
}

/** The nonce this browser was given, cleared so it works once. */
export function takeAppleNonce(req: Request, res: Response, secure: boolean): string | undefined {
  const nonce = read(req, APPLE_NONCE_COOKIE);
  if (req.cookies?.[APPLE_NONCE_COOKIE] !== undefined) res.clearCookie(APPLE_NONCE_COOKIE, options(secure, '/api/v1'));
  return nonce;
}
