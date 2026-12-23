jest.mock('web-push', () => ({ sendNotification: jest.fn() }));

import { ConfigService } from '@nestjs/config';
import { sendNotification } from 'web-push';
import { AppException } from '../../common/errors/app.exception';
import { AlertsService } from './alerts.service';
import { isPushEndpoint, PushMessage, PushService } from './push.service';

const send = sendNotification as unknown as jest.Mock;
const message: PushMessage = { title: 'Record request', body: 'Cedar Clinic asked to see your records.', url: '/dashboard/consents', tag: 'kv-request-1' };
const browser = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc123', p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) };

async function statusOf(p: Promise<unknown>): Promise<number> {
  const err = await p.then(() => null, (e: unknown) => e);
  if (!(err instanceof AppException)) throw new Error(`expected an AppException, got ${String(err)}`);
  return err.getStatus();
}

describe('isPushEndpoint', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/QGx3dGVzdA',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
  ])('accepts %s', (url) => expect(isPushEndpoint(url)).toBe(true));

  it.each([
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com:8443/fcm/send/abc',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/push',
    'https://fcm.googleapis.com.attacker.example/x',
    'https://user:pw@fcm.googleapis.com/x',
    'not a url',
  ])('refuses %s', (url) => expect(isPushEndpoint(url)).toBe(false));
});

function pushService(withKeys = true) {
  const prisma: any = {
    pushSubscription: {
      upsert: jest.fn(async () => undefined),
      findMany: jest.fn(async (): Promise<unknown[]> => []),
      deleteMany: jest.fn(async () => ({ count: 1 })),
    },
  };
  const env = { USER_DASHBOARD_URL: 'https://karevo.example', ...(withKeys && { VAPID_PUBLIC_KEY: 'public-key', VAPID_PRIVATE_KEY: 'private-key' }) };
  return { push: new PushService(new ConfigService(env) as never, prisma), prisma };
}

describe('PushService', () => {
  beforeEach(() => send.mockReset());

  it('is off without VAPID keys: no public key, no subscribing, nothing sent', async () => {
    const { push, prisma } = pushService(false);
    expect(push.publicKey).toBeNull();
    expect(await statusOf(push.subscribe('u1', browser, 'Chrome on Android'))).toBe(503);
    await push.sendToUser('u1', message);
    expect(prisma.pushSubscription.findMany).not.toHaveBeenCalled();
  });

  it("saves a browser's subscription for this person", async () => {
    const { push, prisma } = pushService();
    await push.subscribe('u1', browser, 'Chrome on Android');
    expect(prisma.pushSubscription.upsert).toHaveBeenCalledWith({
      where: { endpoint: browser.endpoint },
      create: { endpoint: browser.endpoint, userId: 'u1', p256dh: browser.p256dh, auth: browser.auth, deviceName: 'Chrome on Android' },
      update: { userId: 'u1', p256dh: browser.p256dh, auth: browser.auth, deviceName: 'Chrome on Android' },
    });
  });

  it("refuses an address that isn't a browser push service (400)", async () => {
    const { push, prisma } = pushService();
    expect(await statusOf(push.subscribe('u1', { ...browser, endpoint: 'https://169.254.169.254/x' }, 'x'))).toBe(400);
    expect(prisma.pushSubscription.upsert).not.toHaveBeenCalled();
  });

  it('sends to each browser and forgets the ones the push service says are gone', async () => {
    const { push, prisma } = pushService();
    prisma.pushSubscription.findMany.mockResolvedValue([
      { id: 's1', ...browser },
      { id: 's2', endpoint: 'https://web.push.apple.com/gone', p256dh: 'p', auth: 'a' },
    ]);
    send.mockResolvedValueOnce({ statusCode: 201 }).mockRejectedValueOnce(Object.assign(new Error('Gone'), { statusCode: 410 }));
    await push.sendToUser('u1', message);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls[0][1])).toEqual(message);
    expect(send.mock.calls[0][2]).toMatchObject({
      vapidDetails: { subject: 'https://karevo.example', publicKey: 'public-key', privateKey: 'private-key' },
      urgency: 'high',
    });
    expect(prisma.pushSubscription.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: 's2' } });
  });

  it('keeps a subscription after a passing failure, and never throws', async () => {
    const { push, prisma } = pushService();
    prisma.pushSubscription.findMany.mockResolvedValue([{ id: 's1', ...browser }]);
    send.mockRejectedValueOnce(Object.assign(new Error('Server error'), { statusCode: 500 }));
    await expect(push.sendToUser('u1', message)).resolves.toBeUndefined();
    expect(prisma.pushSubscription.deleteMany).not.toHaveBeenCalled();
  });
});

describe('AlertsService', () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  function alerts(preferences: { notifyEmail: boolean; notifyPush: boolean } | null, deactivatedAt: Date | null = null) {
    const prisma: any = {
      user: { findUnique: jest.fn(async () => ({ email: 'ada@example.com', name: 'Ada Obi', deactivatedAt, preferences })) },
    };
    const mail = {
      sendInBackground: jest.fn((_what: string, run: () => Promise<unknown>) => void run()),
      sendRecordRequest: jest.fn(async () => undefined),
      sendNewSignIn: jest.fn(async () => undefined),
    };
    const push = { sendToUser: jest.fn(async () => undefined) };
    return { service: new AlertsService(prisma, mail as never, push as never), mail, push };
  }

  it('emails and pushes a record request, naming the organisation and nothing else', async () => {
    const { service, mail, push } = alerts({ notifyEmail: true, notifyPush: true });
    service.recordRequest('u1', 'Cedar Clinic', 'req-1');
    await flush();
    expect(mail.sendRecordRequest).toHaveBeenCalledWith('ada@example.com', 'Ada Obi', 'Cedar Clinic');
    expect(push.sendToUser).toHaveBeenCalledWith('u1', {
      title: 'Record request',
      body: 'Cedar Clinic asked to see your records. Tap to approve or decline.',
      url: '/dashboard/consents',
      tag: 'kv-request-req-1',
    });
  });

  it('follows the Email and Push switches', async () => {
    const emailOnly = alerts({ notifyEmail: true, notifyPush: false });
    emailOnly.service.recordRequest('u1', 'Cedar Clinic', 'req-1');
    const pushOnly = alerts({ notifyEmail: false, notifyPush: true });
    pushOnly.service.recordRequest('u1', 'Cedar Clinic', 'req-1');
    await flush();
    expect(emailOnly.mail.sendRecordRequest).toHaveBeenCalled();
    expect(emailOnly.push.sendToUser).not.toHaveBeenCalled();
    expect(pushOnly.mail.sendRecordRequest).not.toHaveBeenCalled();
    expect(pushOnly.push.sendToUser).toHaveBeenCalled();
  });

  it('uses the defaults (both on) for an account that never saved preferences', async () => {
    const { service, mail, push } = alerts(null);
    service.recordRequest('u1', 'Cedar Clinic', 'req-1');
    await flush();
    expect(mail.sendRecordRequest).toHaveBeenCalled();
    expect(push.sendToUser).toHaveBeenCalled();
  });

  it('alerts no one on a deactivated account', async () => {
    const { service, mail, push } = alerts({ notifyEmail: true, notifyPush: true }, new Date());
    service.recordRequest('u1', 'Cedar Clinic', 'req-1');
    service.newSignIn('u1', 'Safari on iOS');
    await flush();
    expect(mail.sendRecordRequest).not.toHaveBeenCalled();
    expect(mail.sendNewSignIn).not.toHaveBeenCalled();
    expect(push.sendToUser).not.toHaveBeenCalled();
  });

  it('sends a new sign-in alert naming the device', async () => {
    const { service, mail, push } = alerts({ notifyEmail: true, notifyPush: true });
    const at = new Date('2026-12-23T09:45:00Z');
    service.newSignIn('u1', 'Safari on iOS', at);
    await flush();
    expect(mail.sendNewSignIn).toHaveBeenCalledWith('ada@example.com', 'Ada Obi', 'Safari on iOS', at);
    expect(push.sendToUser).toHaveBeenCalledWith('u1', expect.objectContaining({ body: expect.stringContaining('Safari on iOS'), url: '/dashboard/settings?devices=1' }));
  });

  it("doesn't throw when an alert can't be sent", async () => {
    const { service, push } = alerts({ notifyEmail: false, notifyPush: true });
    push.sendToUser.mockRejectedValueOnce(new Error('push service down'));
    expect(() => service.recordRequest('u1', 'Cedar Clinic', 'req-1')).not.toThrow();
    await flush();
  });
});
