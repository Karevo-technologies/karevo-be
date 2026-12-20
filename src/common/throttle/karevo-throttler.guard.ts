import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  ThrottlerModuleOptions,
  ThrottlerStorage,
} from '@nestjs/throttler';
import { Env } from '../../config/env';
import { rateLimitKey, TokenClaims } from './rate-limit-key';

/**
 * Applies the rate limits (limits.ts) to each person rather than to each IP:
 * see rateLimitKey and docs/DECISIONS.md, D-09.
 * Uses in-memory storage: switch to a Redis storage before running more than one instance.
 */
@Injectable()
export class KarevoThrottlerGuard extends ThrottlerGuard {
  /** Patient and organisation tokens use the JwtModule's secret (undefined here); admin tokens their own. */
  private readonly secrets: (string | undefined)[];

  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
    private readonly jwt: JwtService,
    config: ConfigService<Env, true>,
  ) {
    super(options, storageService, reflector);
    this.secrets = [undefined, config.get('JWT_ADMIN_SECRET', { infer: true })];
  }

  protected override async getTracker(req: Record<string, any>): Promise<string> {
    // The library's tracker is the IP, with IPv6 grouped by /64 so one network counts once.
    const ip = (await super.getTracker(req)) || 'unknown';
    return rateLimitKey(req, ip, (token) => this.claims(token));
  }

  /** The claims of a token signed with one of this API's secrets and not expired, else null. */
  private claims(token: string): TokenClaims | null {
    for (const secret of this.secrets) {
      try {
        const { sub, typ } = this.jwt.verify<Record<string, unknown>>(token, secret ? { secret } : {});
        return typeof sub === 'string' && typeof typ === 'string' ? { sub, typ } : null;
      } catch {
        // Not signed with this secret, or expired: try the next one.
      }
    }
    return null;
  }
}
