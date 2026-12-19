import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { Env } from '../../config/env';

/** A Google account, as Google vouches for it. */
export interface GoogleIdentity {
  /** Google's stable account id (`sub`); unlike the email it never changes. */
  sub: string;
  /** Lower-cased. Google has verified that the account owns it. */
  email: string;
  /** Display name, 2-100 characters like a typed one. */
  name: string;
}

/**
 * Google sign-in with the authorization-code flow in a popup (Google Identity
 * Services `initCodeClient`, `ux_mode: 'popup'`). The browser only ever holds
 * a one-time code: we swap it for tokens with the client secret, using the
 * redirect URI `postmessage` that GIS requires for popups, then verify the ID
 * token's signature, audience and expiry before trusting anything in it.
 */
@Injectable()
export class GoogleIdentityService {
  private readonly clientId?: string;
  private readonly client?: OAuth2Client;

  constructor(config: ConfigService<Env, true>) {
    const clientId = config.get('GOOGLE_CLIENT_ID', { infer: true });
    const clientSecret = config.get('GOOGLE_CLIENT_SECRET', { infer: true });
    if (clientId && clientSecret) {
      this.clientId = clientId;
      this.client = new OAuth2Client({ clientId, clientSecret, redirectUri: 'postmessage' });
    }
  }

  async identityFromCode(code: string): Promise<GoogleIdentity> {
    if (!this.client || !this.clientId) {
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.NOT_IMPLEMENTED,
        "Google sign-in isn't available yet. Use your email instead.",
      );
    }

    let payload: TokenPayload | undefined;
    try {
      const { tokens } = await this.client.getToken(code);
      if (!tokens.id_token) throw new Error('no id_token');
      const ticket = await this.client.verifyIdToken({ idToken: tokens.id_token, audience: this.clientId });
      payload = ticket.getPayload();
    } catch {
      // Expired or reused code, wrong client, bad signature: all the same to the user.
      throw AppException.unauthenticated("Google sign-in didn't work. Please try again.");
    }

    if (!payload?.sub || !payload.email) {
      throw AppException.unauthenticated("Google sign-in didn't work. Please try again.");
    }
    if (payload.email_verified !== true) {
      throw AppException.unauthenticated("Your Google account's email address isn't verified yet.");
    }

    const email = payload.email.trim().toLowerCase();
    return { sub: payload.sub, email, name: displayName(payload.name, email) };
  }
}

/** Google's name if it is a usable one, else the email's local part. */
export function displayName(googleName: string | undefined, email: string): string {
  const clean = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 100).trim();
  const name = clean(googleName ?? '');
  if (name.length >= 2) return name;
  const local = clean(email.split('@')[0] ?? '');
  return local.length >= 2 ? local : 'Karevo user';
}
