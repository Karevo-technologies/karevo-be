import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { CryptoService } from '../crypto/crypto.service';
import { requestContextMiddleware } from './request-context';
import { fromPatientActivity, SECURITY_EVENTS } from './security-events';
import { emailHint, SecurityLogService } from './security-log.service';

const crypto = new CryptoService(
  new ConfigService({
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    BLIND_INDEX_KEY: randomBytes(32).toString('base64'),
  }) as never,
);

function setup(fail = false) {
  const rows: Record<string, unknown>[] = [];
  const prisma: any = {
    securityEvent: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (fail) throw new Error('database unavailable');
        rows.push(data);
      }),
    },
  };
  return { log: new SecurityLogService(prisma, crypto), prisma, rows };
}

/** Runs `fn` as if inside an HTTP request with these details. */
function inRequest<T>(fn: () => Promise<T>, headers: Record<string, string> = {}): Promise<T> {
  const req = {
    ip: '203.0.113.7',
    method: 'POST',
    originalUrl: '/api/v1/auth/password/reset?token=secret-token',
    get: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request;
  return new Promise((resolve, reject) => requestContextMiddleware(req, {} as Response, (() => fn().then(resolve, reject)) as NextFunction));
}

describe('SecurityLogService', () => {
  it('records where the request came from, without the query string', async () => {
    const { log, rows } = setup();
    await inRequest(() => log.record({ realm: 'org', event: 'sign_in_failed', outcome: 'failure', reason: 'wrong_password' }), {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0',
      'x-forwarded-for': '198.51.100.1, 10.0.0.1',
    });
    expect(rows[0]).toMatchObject({
      realm: 'org',
      event: 'sign_in_failed',
      outcome: 'failure',
      ip: '203.0.113.7',
      forwardedFor: '198.51.100.1, 10.0.0.1',
      device: 'Chrome on Windows',
      method: 'POST',
      path: '/api/v1/auth/password/reset',
      reason: 'wrong_password',
    });
    expect(JSON.stringify(rows[0])).not.toContain('secret-token');
  });

  it('keeps an address only as a keyed hash and a hint', async () => {
    const { log, rows } = setup();
    await log.record({ realm: 'patient', event: 'sign_in_failed', outcome: 'failure', email: ' Ada.Obi@Clinic.test ' });
    expect(rows[0].emailHint).toBe('ad***@clinic.test');
    expect(rows[0].emailHash).toBe(log.emailHash('ada.obi@clinic.test'));
    expect(JSON.stringify(rows[0])).not.toContain('ada.obi');
  });

  it('never throws outside a transaction, so a broken log cannot lock people out', async () => {
    const { log } = setup(true);
    await expect(log.record({ realm: 'admin', event: 'sign_in', outcome: 'success' })).resolves.toBeUndefined();
  });

  it('fails inside a transaction, so the change and its entry go together', async () => {
    const { log } = setup();
    const tx = { securityEvent: { create: jest.fn(async () => Promise.reject(new Error('rolled back'))) } };
    await expect(log.record({ realm: 'admin', event: 'password_changed', outcome: 'success' }, tx as never)).rejects.toThrow('rolled back');
  });

  it('works outside a request (scheduled jobs)', async () => {
    const { log, rows } = setup();
    await log.record({ realm: 'system', event: 'rate_limited', outcome: 'blocked' });
    expect(rows[0]).toMatchObject({ ip: null, path: null });
  });
});

describe('emailHint', () => {
  it('shows two letters and the domain', () => {
    expect(emailHint('fawaz@example.com')).toBe('fa***@example.com');
    expect(emailHint('a@b.co')).toBe('a***@b.co');
  });
});

describe('fromPatientActivity', () => {
  it('maps every patient security entry to a known event', () => {
    for (const entry of ['Signed in', 'Failed sign-in attempt', 'Signed out', 'Password reset', '2FA disabled', 'Device removed: Chrome on Windows']) {
      const mapped = fromPatientActivity(entry);
      expect(mapped).not.toBeNull();
      expect(SECURITY_EVENTS).toContain(mapped!.event);
    }
  });

  it('ignores entries that are not about security', () => {
    expect(fromPatientActivity('Share token created')).toBeNull();
    expect(fromPatientActivity('New record from Sunrise Hospital: Blood test')).toBeNull();
  });
});
