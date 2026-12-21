import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CryptoService } from '../crypto/crypto.service';
import { describeDevice } from '../modules/auth/device';
import { PrismaService } from '../prisma/prisma.service';
import { requestContext } from './request-context';
import { SecurityEventName, SecurityOutcome, SecurityRealm } from './security-events';

type Db = PrismaService | Prisma.TransactionClient;

export interface SecurityEventInput {
  realm: SecurityRealm;
  event: SecurityEventName;
  outcome: SecurityOutcome;
  /** The patient, staff member or admin the event is about, when known. */
  actorId?: string | null;
  orgId?: string | null;
  sessionId?: string | null;
  /** The address typed or involved. Stored only as a keyed hash and a hint like "ad***@clinic.com". */
  email?: string | null;
  /** A short machine-readable reason, e.g. "unknown_account". Never a password, code or token. */
  reason?: string | null;
  metadata?: Prisma.InputJsonValue;
}

/** "ad***@clinic.com": enough to recognise, not enough to collect addresses. */
export function emailHint(email: string): string {
  const [local, domain = ''] = email.trim().toLowerCase().split('@');
  return `${local.slice(0, 2)}***@${domain}`.slice(0, 120);
}

/**
 * The security log (docs/DECISIONS.md, D-38): every sign-in, sign-out, failed
 * attempt, blocked request and change to how someone signs in, for patients,
 * staff and admins alike. Append-only in the database. Each entry is also
 * written to the application log as one JSON line, for log search and alerts.
 *
 * Recording outside a transaction never throws: a security log that fails must
 * not lock everyone out, so a failure is logged loudly instead.
 */
@Injectable()
export class SecurityLogService {
  private readonly logger = new Logger('Security');

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
  ) {}

  /** Lookup key for an address, the same one `record` stores. */
  emailHash(email: string): string {
    return this.crypto.blindIndex(`security-email:${email.trim().toLowerCase()}`);
  }

  /**
   * Pass `db` (a transaction) only for events that must disappear if the change
   * they describe is rolled back. Failed attempts must be recorded outside one.
   */
  async record(input: SecurityEventInput, db: Db = this.prisma): Promise<void> {
    const ctx = requestContext();
    const email = input.email?.trim().toLowerCase() || null;
    const data = {
      realm: input.realm,
      event: input.event,
      outcome: input.outcome,
      actorId: input.actorId ?? null,
      orgId: input.orgId ?? null,
      sessionId: input.sessionId ?? null,
      emailHash: email ? this.emailHash(email) : null,
      emailHint: email ? emailHint(email) : null,
      ip: ctx?.ip ?? null,
      forwardedFor: ctx?.forwardedFor ?? null,
      userAgent: ctx?.userAgent ?? null,
      device: ctx?.userAgent ? describeDevice(ctx.userAgent).deviceName : null,
      method: ctx?.method ?? null,
      path: ctx?.path ?? null,
      reason: input.reason?.slice(0, 120) ?? null,
      metadata: input.metadata,
    };
    try {
      await db.securityEvent.create({ data });
    } catch (err) {
      // Inside a transaction, the change it describes must fail with it.
      if (db !== this.prisma) throw err;
      this.logger.error(`Security event "${input.event}" not recorded: ${(err as Error).message}`);
      return;
    }
    const line = { ...data, emailHash: undefined, userAgent: undefined, metadata: undefined };
    this.logger.log(JSON.stringify({ security: true, ...line }));
  }
}
