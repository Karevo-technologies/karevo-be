import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createPublicKey, KeyObject, timingSafeEqual, verify, type JsonWebKey } from 'crypto';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { Env } from '../../config/env';

/** An Apple ID, as Apple vouches for it. */
export interface AppleIdentity {
  /** Apple's stable id for this person and our team (`sub`); unlike the email it never changes. */
  sub: string;
  /** Lower-cased. With "Hide My Email" it is a private relay address (@privaterelay.appleid.com). */
  email: string;
  privateEmail: boolean;
}

const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_KEYS_URL = 'https://appleid.apple.com/auth/keys';
const KEYS_FRESH_MS = 60 * 60_000;
/** An unknown key id means Apple rotated keys: fetch again, but at most this often. */
const REFETCH_GAP_MS = 60_000;
const CLOCK_SKEW_S = 60;

type AppleJwk = JsonWebKey & { kid?: string };

/**
 * Sign in with Apple JS in a popup (`usePopup: true`). The browser gets an ID
 * token straight from Apple; we check its RS256 signature against Apple's
 * published keys, then issuer, audience (our Services ID), expiry and the
 * nonce this browser was given (GET /auth/apple/nonce), so a token can't be
 * replayed from elsewhere. No client secret is needed for this.
 */
@Injectable()
export class AppleIdentityService {
  private readonly logger = new Logger(AppleIdentityService.name);
  private readonly clientId?: string;
  private keys: { fetchedAt: number; byKid: Map<string, KeyObject> } | null = null;

  constructor(config: ConfigService<Env, true>) {
    this.clientId = config.get('APPLE_CLIENT_ID', { infer: true });
  }

  async identityFromToken(idToken: string, nonce: string | undefined): Promise<AppleIdentity> {
    if (!this.clientId) {
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.NOT_IMPLEMENTED,
        "Apple sign-in isn't available yet. Use your email instead.",
      );
    }
    const failed = () => AppException.unauthenticated("Apple sign-in didn't work. Please try again.");

    const parts = idToken.split('.');
    if (parts.length !== 3) throw failed();
    let header: { alg?: unknown; kid?: unknown };
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      throw failed();
    }
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw failed();

    const key = await this.key(header.kid);
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    if (!key || !verify('RSA-SHA256', signed, key, Buffer.from(parts[2], 'base64url'))) throw failed();

    const now = Math.floor(Date.now() / 1000);
    const aud = claims.aud;
    const forUs = aud === this.clientId || (Array.isArray(aud) && aud.includes(this.clientId));
    if (claims.iss !== APPLE_ISSUER || !forUs) throw failed();
    if (typeof claims.exp !== 'number' || claims.exp < now - CLOCK_SKEW_S) throw failed();
    if (typeof claims.iat === 'number' && claims.iat > now + CLOCK_SKEW_S) throw failed();
    if (!nonce || !nonceMatches(claims.nonce, nonce)) throw failed();
    if (typeof claims.sub !== 'string' || !claims.sub || typeof claims.email !== 'string' || !claims.email.includes('@')) {
      throw failed();
    }
    if (claims.email_verified !== true && claims.email_verified !== 'true') {
      throw AppException.unauthenticated("Your Apple ID's email address isn't verified yet.");
    }
    const privateEmail = claims.is_private_email === true || claims.is_private_email === 'true';
    return { sub: claims.sub, email: claims.email.trim().toLowerCase(), privateEmail };
  }

  /** Apple's public signing keys, cached for an hour. */
  private async key(kid: string): Promise<KeyObject | undefined> {
    const age = this.keys ? Date.now() - this.keys.fetchedAt : Infinity;
    if (this.keys && age < KEYS_FRESH_MS && this.keys.byKid.has(kid)) return this.keys.byKid.get(kid);
    if (this.keys && age < REFETCH_GAP_MS) return this.keys.byKid.get(kid);
    try {
      const byKid = new Map<string, KeyObject>();
      for (const jwk of await this.fetchKeys()) {
        if (jwk.kty === 'RSA' && typeof jwk.kid === 'string') byKid.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
      }
      this.keys = { fetchedAt: Date.now(), byKid };
    } catch (err) {
      this.logger.warn(`Could not fetch Apple's sign-in keys: ${(err as Error).message}`);
    }
    return this.keys?.byKid.get(kid);
  }

  /** Separate so tests can supply keys. */
  protected async fetchKeys(): Promise<AppleJwk[]> {
    const res = await fetch(APPLE_KEYS_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: AppleJwk[] };
    return body.keys ?? [];
  }
}

/** Apple puts the nonce in the token as given; some clients send its SHA-256 instead. Either is accepted. */
function nonceMatches(claim: unknown, nonce: string): boolean {
  if (typeof claim !== 'string') return false;
  const hashed = createHash('sha256').update(nonce).digest('hex');
  return safeEqual(claim, nonce) || safeEqual(claim, hashed);
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The name Apple gave the app (only on the first sign-in), else a neutral one: relay addresses are random letters. */
export function appleDisplayName(name: { firstName?: string; lastName?: string } | undefined, apple: AppleIdentity): string {
  const clean = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  const full = clean(`${clean(name?.firstName)} ${clean(name?.lastName)}`).slice(0, 100).trim();
  if (full.length >= 2) return full;
  if (apple.privateEmail) return 'Karevo user';
  const local = clean(apple.email.split('@')[0]).slice(0, 100);
  return local.length >= 2 ? local : 'Karevo user';
}
