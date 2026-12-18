import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { REQUIRES_VERIFIED_NIN } from '../../common/auth/decorators';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { JwtAuthGuard } from './jwt-auth.guard';
import { SessionService } from './session.service';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';

async function run(requireVerifiedNin: boolean, ninStatus: string) {
  const jwt = new JwtService({ secret: SECRET });
  const token = await jwt.signAsync({ sub: 'u1', sid: 's1', typ: 'access' });
  const reflector = {
    getAllAndOverride: jest.fn((key: string) => (key === REQUIRES_VERIFIED_NIN ? true : undefined)),
  } as unknown as Reflector;
  const sessions = { validateForRequest: jest.fn(async () => ({ id: 'u1', sessionId: 's1', ninStatus })) } as unknown as SessionService;
  const config = new ConfigService({ REQUIRE_VERIFIED_NIN: requireVerifiedNin });
  const guard = new JwtAuthGuard(reflector, jwt, sessions, config as never);
  const req = { get: () => `Bearer ${token}` };
  const ctx = {
    getHandler: () => ({}),
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  return guard.canActivate(ctx);
}

describe('JwtAuthGuard NIN gate', () => {
  it('lets anyone through when REQUIRE_VERIFIED_NIN is off', async () => {
    await expect(run(false, 'not_provided')).resolves.toBe(true);
  });

  it('blocks unverified users when REQUIRE_VERIFIED_NIN is on', async () => {
    const err = await run(true, 'not_provided').catch((e) => e);
    expect(err).toBeInstanceOf(AppException);
    expect((err as AppException).code).toBe(ErrorCode.NIN_NOT_VERIFIED);
  });

  it('lets verified users through when it is on', async () => {
    await expect(run(true, 'verified')).resolves.toBe(true);
  });
});
