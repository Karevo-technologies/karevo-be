import { Injectable } from '@nestjs/common';
import { ActivityKind, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { fromPatientActivity } from '../security/security-events';
import { SecurityLogService } from '../security/security-log.service';

export interface ActivityContext {
  device?: string | null;
  location?: string | null;
  metadata?: Prisma.InputJsonValue;
}

type Db = PrismaService | Prisma.TransactionClient;

/** Badge shown next to an organisation activity entry. */
export type OrgActivityStatus = 'pending' | 'approved' | 'declined' | 'viewed' | 'info';

/**
 * Append-only audit log (spec: "Every write to records, consents, tokens,
 * sessions and PIN appends an ActivityEvent"). Pass the transaction client as
 * `db` so the event commits or rolls back with the write it describes.
 */
@Injectable()
export class ActivityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly security: SecurityLogService,
  ) {}

  /** Security events (sign-ins, password changes…) also go to the security log, in the same transaction. */
  async record(userId: string, kind: ActivityKind, event: string, ctx: ActivityContext = {}, db: Db = this.prisma) {
    const security = kind === 'consent' ? null : fromPatientActivity(event);
    if (security) await this.security.record({ realm: 'patient', actorId: userId, ...security }, db);
    return db.activityEvent.create({
      data: {
        userId,
        kind,
        event,
        device: ctx.device ?? null,
        location: ctx.location ?? null,
        metadata: ctx.metadata,
      },
    });
  }

  /** The organisation-side log shown on the organisation dashboard's Activity page. */
  recordOrg(
    orgId: string,
    memberId: string | null,
    action: string,
    description: string,
    status: OrgActivityStatus,
    db: Db = this.prisma,
  ) {
    return db.orgActivityEvent.create({ data: { orgId, memberId, action, description, status } });
  }
}
