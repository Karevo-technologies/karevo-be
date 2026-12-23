import { Injectable, Logger } from '@nestjs/common';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PushService } from './push.service';

/**
 * Tells patients about things that need them, outside the app (D-45): by email
 * when Notifications > Email is on, and on their devices when push is on.
 * Alerts name the organisation, never the reason it gave: emails and lock
 * screens aren't private. Everything runs in the background and never fails
 * the request that caused it.
 */
@Injectable()
export class AlertsService {
  private readonly logger = new Logger(AlertsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly push: PushService,
  ) {}

  /** An organisation asked to see the patient's records. */
  recordRequest(userId: string, orgName: string, requestId: string): void {
    this.inBackground('record request', async () => {
      const to = await this.recipient(userId);
      if (!to) return;
      if (to.email) this.mail.sendInBackground('record request', () => this.mail.sendRecordRequest(to.address, to.name, orgName));
      if (to.push) {
        await this.push.sendToUser(userId, {
          title: 'Record request',
          body: `${orgName} asked to see your records. Tap to approve or decline.`,
          url: '/dashboard/consents',
          tag: `kv-request-${requestId}`,
        });
      }
    });
  }

  /** A browser this account hasn't used before signed in. */
  newSignIn(userId: string, device: string, at: Date = new Date()): void {
    this.inBackground('new sign-in', async () => {
      const to = await this.recipient(userId);
      if (!to) return;
      if (to.email) this.mail.sendInBackground('new sign-in', () => this.mail.sendNewSignIn(to.address, to.name, device, at));
      if (to.push) {
        await this.push.sendToUser(userId, {
          title: 'New sign-in to Karevo',
          body: `${device} just signed in to your account. Not you? Tap to check your devices.`,
          url: '/dashboard/settings?devices=1',
          tag: 'kv-sign-in',
        });
      }
    });
  }

  private async recipient(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, name: true, deactivatedAt: true, preferences: { select: { notifyEmail: true, notifyPush: true } } },
    });
    if (!user || user.deactivatedAt) return null;
    return {
      address: user.email,
      name: user.name,
      // No preferences row yet means the defaults: both on.
      email: user.preferences?.notifyEmail ?? true,
      push: user.preferences?.notifyPush ?? true,
    };
  }

  private inBackground(what: string, run: () => Promise<void>): void {
    Promise.resolve()
      .then(run)
      .catch((err: unknown) => this.logger.error(`Could not send the ${what} alert: ${(err as Error).message}`));
  }
}
