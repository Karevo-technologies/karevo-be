import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PushSubscription } from '@prisma/client';
import { sendNotification } from 'web-push';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { Env } from '../../config/env';
import { PrismaService } from '../../prisma/prisma.service';

/** What the patient app's service worker shows (public/sw.js). */
export interface PushMessage {
  title: string;
  body: string;
  /** Path in the patient app to open when the alert is tapped. */
  url: string;
  /** Alerts with the same tag replace each other on the device. */
  tag: string;
}

// The browsers' push services. A subscription naming any other host is refused,
// so a stored address can never make the API call somewhere else.
const PUSH_HOSTS = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']);
const PUSH_HOST_SUFFIXES = ['.notify.windows.com', '.push.apple.com'];

/** Most browsers (and installed apps) one person keeps subscribed; the oldest go first. */
const MAX_PER_USER = 10;

export function isPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOSTS.has(host) || PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** Web Push with VAPID keys. Off (no keys) means no subscriptions and no sending. */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private readonly vapid?: { subject: string; publicKey: string; privateKey: string };

  constructor(
    config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
  ) {
    const publicKey = config.get('VAPID_PUBLIC_KEY', { infer: true });
    const privateKey = config.get('VAPID_PRIVATE_KEY', { infer: true });
    if (publicKey && privateKey) {
      const subject = String(config.get('VAPID_SUBJECT', { infer: true }) ?? config.get('USER_DASHBOARD_URL', { infer: true }));
      this.vapid = { subject, publicKey, privateKey };
    }
  }

  /** For the browser's pushManager.subscribe; null while push is switched off. */
  get publicKey(): string | null {
    return this.vapid?.publicKey ?? null;
  }

  async subscribe(userId: string, sub: { endpoint: string; p256dh: string; auth: string }, deviceName: string): Promise<void> {
    if (!this.vapid) {
      throw new AppException(HttpStatus.SERVICE_UNAVAILABLE, ErrorCode.NOT_IMPLEMENTED, "Push alerts aren't available yet.");
    }
    if (!isPushEndpoint(sub.endpoint)) {
      throw AppException.validation({ endpoint: "That isn't a browser push address." });
    }
    const data = { userId, p256dh: sub.p256dh, auth: sub.auth, deviceName };
    // The same browser re-subscribing, maybe after another person signed in on it: it now alerts this person only.
    await this.prisma.pushSubscription.upsert({ where: { endpoint: sub.endpoint }, create: { endpoint: sub.endpoint, ...data }, update: data });

    const extra = await this.prisma.pushSubscription.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      skip: MAX_PER_USER,
      select: { id: true },
    });
    if (extra.length) await this.prisma.pushSubscription.deleteMany({ where: { id: { in: extra.map((s) => s.id) } } });
  }

  async unsubscribe(userId: string, endpoint: string): Promise<void> {
    await this.prisma.pushSubscription.deleteMany({ where: { userId, endpoint } });
  }

  /** Sends to every browser this person subscribed. Never throws: an alert must not break what caused it. */
  async sendToUser(userId: string, message: PushMessage): Promise<void> {
    if (!this.vapid) return;
    const subs = await this.prisma.pushSubscription.findMany({ where: { userId } });
    await Promise.all(subs.map((s) => this.sendOne(s, message)));
  }

  private async sendOne(sub: PushSubscription, message: PushMessage): Promise<void> {
    try {
      await sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(message),
        { vapidDetails: this.vapid, TTL: 6 * 60 * 60, urgency: 'high', timeout: 10_000 },
      );
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        // Unsubscribed, or the browser data was cleared: the push service will never deliver here again.
        await this.prisma.pushSubscription.deleteMany({ where: { id: sub.id } });
        return;
      }
      this.logger.warn(`Push to ${new URL(sub.endpoint).host} failed: ${status ?? (err as Error).message}`);
    }
  }
}
