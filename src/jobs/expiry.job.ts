import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';

const BATCH = 500;

/**
 * Marks active consents `expired` once `expiresAt` passes (spec: "Expiry"), and
 * records "Access for … expired" in the patient's activity. Access itself already
 * ends on time, because every organisation read checks `expiresAt`, so this runs
 * hourly with the email-code clean-up and the database can pause between runs (D-47).
 * Share tokens need no sweep: a token is dead when revokedAt, usedAt or a past
 * expiresAt is set, and every read checks that (docs/DECISIONS.md, D-07).
 */
@Injectable()
export class ExpiryJob {
  private readonly logger = new Logger(ExpiryJob.name);

  constructor(private readonly prisma: PrismaService) {}

  @Cron(CronExpression.EVERY_HOUR)
  async run() {
    try {
      let expired: number;
      do {
        expired = await this.expireBatch(new Date());
        if (expired) this.logger.log(`Expired ${expired} consent(s)`);
      } while (expired === BATCH);
    } catch (err) {
      this.logger.error('Consent expiry run failed', err as Error);
    }
  }

  /**
   * Email codes hold addresses of people who may never have made an account, so
   * they are kept only as long as the per-address limits look back: one day.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async purgeEmailCodes() {
    try {
      const { count } = await this.prisma.emailCode.deleteMany({
        where: { createdAt: { lt: new Date(Date.now() - 25 * 60 * 60 * 1000) } },
      });
      if (count) this.logger.log(`Deleted ${count} old email code(s)`);
    } catch (err) {
      this.logger.error('Email code clean-up failed', err as Error);
    }
  }

  async expireBatch(now: Date): Promise<number> {
    const due = await this.prisma.consentRequest.findMany({
      where: { status: 'active', expiresAt: { lte: now } },
      select: { id: true, userId: true, org: { select: { name: true } } },
      take: BATCH,
    });
    if (!due.length) return 0;

    await this.prisma.$transaction([
      this.prisma.consentRequest.updateMany({
        where: { id: { in: due.map((c) => c.id) }, status: 'active' },
        data: { status: 'expired', resolvedAt: now },
      }),
      this.prisma.activityEvent.createMany({
        data: due.map((c) => ({
          userId: c.userId,
          kind: 'consent' as const,
          event: `Access for ${c.org.name} expired`,
          metadata: { consentId: c.id },
        })),
      }),
    ]);
    return due.length;
  }
}
