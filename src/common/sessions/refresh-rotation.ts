import { HttpStatus } from '@nestjs/common';
import { CryptoService } from '../../crypto/crypto.service';
import { AppException } from '../errors/app.exception';

/**
 * How long a refresh token still works after being replaced (docs/DECISIONS.md, D-13).
 * Reloading while a refresh is on its way loses the answer, and with it the new
 * cookie, so the browser honestly sends the old token again.
 */
export const REFRESH_GRACE_MS = 60_000;

export interface RotatingSession {
  id: string;
  refreshTokenHash: string;
  previousTokenHash: string | null;
  rotatedAt: Date | null;
}

export type RotationPlan =
  /** The current token: replace it with `nextSecret`. */
  | { kind: 'rotate'; nextSecret: string }
  /** Replaced under a minute ago: answer with the token that is already current. */
  | { kind: 'keep'; secret: string }
  /** An old token was replayed: end the session. */
  | { kind: 'reuse' };

/**
 * What to do with a presented refresh secret. Shared by every realm.
 *
 * The next secret is derived from the current one with a server-side key, so a
 * repeated request gets the same answer, in whatever order the answers arrive,
 * without storing a usable token. A token replaced under a minute ago isn't
 * replaced again, so the one before it always gets its full grace period.
 */
export function planRotation(crypto: CryptoService, session: RotatingSession, secret: string, now = Date.now()): RotationPlan {
  const presented = crypto.sha256(secret);
  const inGrace = session.rotatedAt !== null && now - session.rotatedAt.getTime() < REFRESH_GRACE_MS;

  if (crypto.safeEqual(session.refreshTokenHash, presented)) {
    return inGrace ? { kind: 'keep', secret } : { kind: 'rotate', nextSecret: crypto.nextRefreshSecret(session.id, secret) };
  }
  if (inGrace && session.previousTokenHash && crypto.safeEqual(session.previousTokenHash, presented)) {
    const current = crypto.nextRefreshSecret(session.id, secret);
    if (crypto.safeEqual(session.refreshTokenHash, crypto.sha256(current))) return { kind: 'keep', secret: current };
  }
  return { kind: 'reuse' };
}

/** Whether a secret is the session's current one or the one before it, for signing out. */
export function belongsToSession(crypto: CryptoService, session: RotatingSession, secret: string): boolean {
  const presented = crypto.sha256(secret);
  return (
    crypto.safeEqual(session.refreshTokenHash, presented) ||
    (session.previousTokenHash !== null && crypto.safeEqual(session.previousTokenHash, presented))
  );
}

/**
 * Whether a failed refresh means the session is over, so its cookie should go.
 * A database timeout doesn't: the person must be able to try again.
 */
export function endsSession(err: unknown): boolean {
  return err instanceof AppException && err.getStatus() === HttpStatus.UNAUTHORIZED;
}
