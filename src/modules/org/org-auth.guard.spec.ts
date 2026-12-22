import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { IS_PUBLIC } from '../../common/auth/decorators';
import { REALM } from '../../common/auth/realm';
import { ALLOW_WITHOUT_TWO_FACTOR, ORG_ROLES } from './org-context';
import { OrgAuthGuard } from './org-auth.guard';
import { OrgSessionService } from './org-session.service';

/** A request to an organisation route, with metadata as the decorators would set it. */
function run({ twoFactorEnabled, meta = {}, role = 'member' }: { twoFactorEnabled: boolean; meta?: Record<string, unknown>; role?: string }) {
  const handler = () => undefined;
  const reflector = {
    getAllAndOverride: jest.fn((key: string) => ({ [REALM]: 'org', ...meta })[key]),
    get: jest.fn((key: string) => ({ [REALM]: 'org', ...meta })[key]),
  };
  const jwt = { verifyAsync: jest.fn(async () => ({ sub: 'm-1', sid: 's-1', typ: 'org_access' })) };
  const sessions = { validateForRequest: jest.fn(async () => ({ id: 'm-1', sessionId: 's-1', orgId: 'org-1', role, orgStatus: 'verified', twoFactorEnabled })) };
  const req = { get: () => 'Bearer token' } as unknown as Record<string, unknown>;
  const ctx = {
    getHandler: () => handler,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  const guard = new OrgAuthGuard(reflector as unknown as Reflector, jwt as unknown as JwtService, sessions as unknown as OrgSessionService);
  return guard.canActivate(ctx);
}

describe('OrgAuthGuard: two-factor is required (D-42)', () => {
  it('lets staff with two-factor through', async () => {
    await expect(run({ twoFactorEnabled: true })).resolves.toBe(true);
  });

  it('refuses every other route until two-factor is set up', async () => {
    await expect(run({ twoFactorEnabled: false })).rejects.toMatchObject({ status: 403, code: 'TWO_FACTOR_REQUIRED' });
  });

  it('allows the routes that setting it up needs', async () => {
    await expect(run({ twoFactorEnabled: false, meta: { [ALLOW_WITHOUT_TWO_FACTOR]: true } })).resolves.toBe(true);
  });

  it('asks for two-factor before anything else, even on admin-only routes', async () => {
    await expect(run({ twoFactorEnabled: false, meta: { [ORG_ROLES]: ['admin'] } })).rejects.toMatchObject({ code: 'TWO_FACTOR_REQUIRED' });
  });

  it('public routes such as sign-in, refresh and sign-out are unaffected', async () => {
    await expect(run({ twoFactorEnabled: false, meta: { [IS_PUBLIC]: true } })).resolves.toBe(true);
  });
});
