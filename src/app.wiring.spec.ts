import { NestExpressApplication } from '@nestjs/platform-express';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { LIMITS } from './common/throttle/limits';
import { MAX_DOCUMENT_BYTES } from './modules/org/org-documents';
import { setTestEnv } from './test-env';

setTestEnv();

// Required after the env is set, because ConfigModule.forRoot validates when app.module loads.
const { AppModule } = require('./app.module');
const { PrismaService } = require('./prisma/prisma.service');
const { configureApp } = require('./app.setup');

const USER_ID = '6f7c1d1e-0000-4000-8000-000000000001';
const SESSION_ID = '6f7c1d1e-0000-4000-8000-0000000000aa';
const MEMBER_ID = '6f7c1d1e-0000-4000-8000-0000000000b1';
const ADMIN_ID = '6f7c1d1e-0000-4000-8000-0000000000c1';
const live = () => ({ revokedAt: null, expiresAt: new Date(Date.now() + 60_000), lastActiveAt: new Date() });

/**
 * Boots the real AppModule with Prisma faked out, to check routing, guards,
 * validation and the error shape end to end without a database.
 */
describe('App wiring', () => {
  let app: NestExpressApplication;
  let token: string;
  let ninStatus: 'pending' | 'verified';
  let orgToken: string;
  let adminToken: string;
  let orgRole: 'admin' | 'member';
  let orgStatus: 'pending' | 'verified';
  let orgTwoFactor: boolean;
  let adminRole: 'super_admin' | 'analyst';

  beforeAll(async () => {
    const prisma = {
      session: {
        findUnique: jest.fn(async () => ({
          id: SESSION_ID,
          userId: USER_ID,
          revokedAt: null,
          expiresAt: new Date(Date.now() + 60_000),
          lastActiveAt: new Date(),
          user: { ninStatus, deactivatedAt: null, preferences: { autoSignOutMinutes: 15 } },
        })),
        update: jest.fn(),
      },
      user: { findMany: jest.fn(async () => []) },
      consentRequest: { findMany: jest.fn(async () => []) },
      healthRecord: { findMany: jest.fn(async () => []) },
      orgSession: {
        findUnique: jest.fn(async () => ({
          id: SESSION_ID,
          memberId: MEMBER_ID,
          ...live(),
          member: { status: 'active', role: orgRole, orgId: 'org-1', totpConfirmedAt: orgTwoFactor ? new Date() : null, org: { status: orgStatus } },
        })),
        update: jest.fn(),
      },
      adminSession: {
        findUnique: jest.fn(async () => ({
          id: SESSION_ID,
          adminId: ADMIN_ID,
          ...live(),
          admin: { status: 'active', role: adminRole },
        })),
        update: jest.fn(),
      },
      adminUser: {
        findUnique: jest.fn(async () => ({ id: ADMIN_ID, email: 'a@karevo.ng', name: 'A', role: adminRole })),
      },
      $queryRaw: jest.fn(async () => [{ '?column?': 1 }]),
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app);
    await app.init();
    const jwt = app.get(JwtService);
    token = await jwt.signAsync({ sub: USER_ID, sid: SESSION_ID, typ: 'access' });
    orgToken = await jwt.signAsync({ sub: MEMBER_ID, sid: SESSION_ID, typ: 'org_access' });
    adminToken = await jwt.signAsync(
      { sub: ADMIN_ID, sid: SESSION_ID, typ: 'admin_access' },
      { secret: process.env.JWT_ADMIN_SECRET },
    );
  });

  beforeEach(() => {
    ninStatus = 'verified';
    orgRole = 'admin';
    orgStatus = 'verified';
    orgTwoFactor = true;
    adminRole = 'super_admin';
  });

  afterAll(() => app.close());

  const http = () => request(app.getHttpServer());

  it('rejects requests without a bearer token', async () => {
    const res = await http().get('/api/v1/me');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: { code: 'UNAUTHENTICATED', message: expect.any(String) } });
  });

  it('returns field errors in the standard shape', async () => {
    const res = await http()
      .post('/api/v1/auth/register')
      .send({ name: 'Ada', email: 'not-an-email', nin: '123', password: 'short' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.fields).toEqual(
      expect.objectContaining({
        email: expect.any(String),
        nin: 'NIN must be exactly 11 digits',
        password: expect.any(String),
      }),
    );
  });

  it('rejects unknown body fields', async () => {
    const res = await http()
      .post('/api/v1/auth/login')
      .send({ email: 'a@b.co', password: 'x', nin: '12345678901', isAdmin: true });
    expect(res.status).toBe(400);
    expect(res.body.error.fields).toHaveProperty('isAdmin');
  });

  it('returns paginated data for implemented endpoints', async () => {
    const res = await http().get('/api/v1/records').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [], nextCursor: null });
  });

  it('lets unverified users through NIN-gated routes while REQUIRE_VERIFIED_NIN is off', async () => {
    ninStatus = 'pending';
    // An invalid body reaches validation (400), so the NIN gate did not block it (403).
    const res = await http()
      .post(`/api/v1/consents/${SESSION_ID}/approve`)
      .set('Authorization', `Bearer ${token}`)
      .send({ days: 14 });
    expect(res.status).toBe(400);
  });

  it('validates consent days against 7, 30 and 90', async () => {
    const res = await http()
      .post(`/api/v1/consents/${SESSION_ID}/approve`)
      .set('Authorization', `Bearer ${token}`)
      .send({ days: 14 });
    expect(res.status).toBe(400);
    expect(res.body.error.fields.days).toBe('days must be one of 7, 30 or 90');
  });

  it('refuses refresh calls from an untrusted origin', async () => {
    const res = await http().post('/api/v1/auth/refresh').set('Origin', 'https://evil.example');
    expect(res.status).toBe(403);
  });

  it('answers refresh without a cookie with 401', async () => {
    const res = await http().post('/api/v1/auth/refresh').set('Origin', 'http://localhost:5173');
    expect(res.status).toBe(401);
  });

  describe('realms', () => {
    const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

    it('serves the health check without a token', async () => {
      const res = await http().get('/api/v1/health');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok', database: 'ok' });
    });

    it.each([
      ['a patient token', '/api/v1/org/me', () => token],
      ['a patient token', '/api/v1/admin/me', () => token],
      ['an organisation token', '/api/v1/me', () => orgToken],
      ['an organisation token', '/api/v1/admin/me', () => orgToken],
      ['an admin token', '/api/v1/me', () => adminToken],
      ['an admin token', '/api/v1/org/me', () => adminToken],
    ])('refuses %s on %s', async (_label, path, t) => {
      const res = await http().get(path).set(bearer(t()));
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('lets each token into its own realm', async () => {
      expect((await http().get('/api/v1/admin/me').set(bearer(adminToken))).status).toBe(200);
    });

    it('enforces admin roles on the server', async () => {
      adminRole = 'analyst';
      const res = await http().get('/api/v1/admin/orgs').set(bearer(adminToken));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('limits team management to organisation admins', async () => {
      orgRole = 'member';
      const res = await http()
        .post('/api/v1/org/members')
        .set(bearer(orgToken))
        .send({ name: 'New Person', email: 'new@org.ng', role: 'member' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('lets staff without two-factor do nothing but set it up (D-42)', async () => {
      orgTwoFactor = false;
      const patients = await http().get('/api/v1/org/patients/KV-1111-2222-3333').set(bearer(orgToken));
      expect(patients.status).toBe(403);
      expect(patients.body.error.code).toBe('TWO_FACTOR_REQUIRED');
      const members = await http().get('/api/v1/org/members').set(bearer(orgToken));
      expect(members.body.error.code).toBe('TWO_FACTOR_REQUIRED');
      // Setting it up is allowed: an empty body reaches validation instead of being refused.
      const setup = await http().post('/api/v1/org/me/2fa/setup').set(bearer(orgToken)).send({});
      expect(setup.status).toBe(400);
      const confirm = await http().post('/api/v1/org/me/2fa/confirm').set(bearer(orgToken)).send({});
      expect(confirm.status).toBe(400);
    });

    it('lets only super admins reset an organisation member two-factor, with a reason', async () => {
      const path = '/api/v1/admin/orgs/6f7c1d1e-0000-4000-8000-0000000000d1/members/6f7c1d1e-0000-4000-8000-0000000000d2/reset-mfa';
      adminRole = 'analyst';
      expect((await http().post(path).set(bearer(adminToken)).send({ reasonCode: 'identity_confirmed' })).status).toBe(403);
      adminRole = 'super_admin';
      const noReason = await http().post(path).set(bearer(adminToken)).send({});
      expect(noReason.status).toBe(400);
      expect(Object.keys(noReason.body.error.fields)).toContain('reasonCode');
    });

    it('blocks patient work until Karevo approves the organisation', async () => {
      orgStatus = 'pending';
      const res = await http().get('/api/v1/org/patients/KV-1111-2222-3333').set(bearer(orgToken));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ORG_NOT_VERIFIED');
    });

    it('blocks team invites until Karevo approves the organisation', async () => {
      orgStatus = 'pending';
      const res = await http()
        .post('/api/v1/org/members')
        .set(bearer(orgToken))
        .send({ name: 'New Person', email: 'new@org.ng', role: 'member' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ORG_NOT_VERIFIED');
    });

    it('checks the details of an organisation sign-up', async () => {
      const res = await http()
        .post('/api/v1/org/auth/register')
        .send({ email: 'a@org.ng', signupToken: 'x'.repeat(43), password: 'short', name: 'Ada Obi', orgName: 'L', kind: 'spaceship', phone: 'x' });
      expect(res.status).toBe(400);
      expect(Object.keys(res.body.error.fields).sort()).toEqual(['kind', 'orgName', 'password', 'phone']);
    });

    it('takes documents from organisation admins only, up to the size limit', async () => {
      orgStatus = 'pending';
      const upload = (type: string, size: number) =>
        http()
          .put(`/api/v1/org/verification/documents/${type}`)
          .set(bearer(orgToken))
          .attach('file', Buffer.alloc(size, '%PDF-'), 'cac.pdf');

      expect((await upload('passport', 10)).status).toBe(400);
      const big = await upload('licence', MAX_DOCUMENT_BYTES + 1);
      expect(big.status).toBe(413);
      expect(big.body.error.code).toBe('VALIDATION_FAILED');
      orgRole = 'member';
      expect((await upload('licence', 10)).status).toBe(403);
    });

    it('keeps organisation documents from admins who do not review them', async () => {
      adminRole = 'analyst';
      const res = await http()
        .get('/api/v1/admin/orgs/6f7c1d1e-0000-4000-8000-0000000000d1/documents/licence')
        .set(bearer(adminToken));
      expect(res.status).toBe(403);
    });

    it('requires a reason code on admin actions', async () => {
      const res = await http()
        .post('/api/v1/admin/orgs/6f7c1d1e-0000-4000-8000-0000000000d1/approve')
        .set(bearer(adminToken))
        .send({});
      expect(res.status).toBe(400);
      expect(res.body.error.fields).toHaveProperty('reasonCode');
    });
  });

  // Every request in these tests comes from the same IP, as requests from many
  // people do behind Render's and Vercel's proxies (D-09).
  describe('rate limits', () => {
    const OTHER_USER_ID = '6f7c1d1e-0000-4000-8000-000000000002';
    const remaining = (res: request.Response) => Number(res.headers['x-ratelimit-remaining']);
    const PER_MINUTE = LIMITS.default.default.limit;

    it('counts signed-in requests per account, not per IP', async () => {
      const jwt = app.get(JwtService);
      const other = await jwt.signAsync({ sub: OTHER_USER_ID, sid: SESSION_ID, typ: 'access' });
      const forged = await jwt.signAsync({ sub: OTHER_USER_ID, sid: SESSION_ID, typ: 'access' }, { secret: 'f'.repeat(32) });
      const records = (bearer?: string) => {
        const req = http().get('/api/v1/records');
        return bearer ? req.set('Authorization', `Bearer ${bearer}`) : req;
      };

      const first = remaining(await records(token));
      expect(remaining(await records(token))).toBe(first - 1);
      // Another account starts with its own full allowance.
      expect(remaining(await records(other))).toBe(PER_MINUTE - 1);
      // A token this API didn't sign can't claim that account: it counts against the IP, like no token.
      const anonymous = remaining(await records(forged));
      expect(remaining(await records())).toBe(anonymous - 1);
    });

    it('gives each email address its own sign-up limit', async () => {
      // An invalid body still counts: the limit is checked before validation.
      const start = (email: string) => http().post('/api/v1/auth/register/start').send({ email });
      const allowed = LIMITS.emailCode.default.limit;

      for (let i = 0; i <= allowed; i++) expect((await start(`person-${i}`)).status).toBe(400);

      for (let i = 0; i < allowed; i++) expect((await start('same-person')).status).toBe(400);
      const over = await start('same-person');
      expect(over.status).toBe(429);
      expect(over.body.error.code).toBe('RATE_LIMITED');
    });

    it('counts session refreshes per session', async () => {
      const refresh = (sessionId: string) =>
        http().post('/api/v1/auth/refresh').set('Origin', 'https://evil.example').set('Cookie', `karevo_rt=${sessionId}.secret`);

      const first = remaining(await refresh('6f7c1d1e-0000-4000-8000-0000000000d1'));
      expect(remaining(await refresh('6f7c1d1e-0000-4000-8000-0000000000d1'))).toBe(first - 1);
      expect(remaining(await refresh('6f7c1d1e-0000-4000-8000-0000000000d2'))).toBe(PER_MINUTE - 1);
    });

    it('gives Google sign-in its own limit, above the password one', async () => {
      const res = await http().post('/api/v1/auth/google').set('Origin', 'https://evil.example').send({ code: 'x' });
      expect(Number(res.headers['x-ratelimit-limit'])).toBe(LIMITS.google.default.limit);
      expect(LIMITS.google.default.limit).toBeGreaterThan(LIMITS.login.default.limit);
    });
  });
});
