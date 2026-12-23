import { ConfigService } from '@nestjs/config';
import { SessionService } from './session.service';

const DEVICE = 'device-token-abcdefghijklmnopqrstuvwxyz012345';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1';

/** `seen`: rows matching this browser's cookie; `known`: browsers the account already had. */
function make({ seen, known }: { seen: number; known: number }) {
  const prisma: any = {
    session: { create: jest.fn(async ({ data }) => ({ id: 's-1', ...data })) },
    knownDevice: {
      updateMany: jest.fn(async () => ({ count: seen })),
      count: jest.fn(async () => known),
      createMany: jest.fn(async () => ({ count: 1 })),
    },
  };
  const crypto: any = { randomToken: () => 'secret', sha256: (s: string) => `sha256:${s}` };
  const config = new ConfigService({ JWT_ACCESS_TTL_SECONDS: 900, REFRESH_TTL_DAYS: 30 });
  const service = new SessionService(prisma, {} as never, crypto, { record: jest.fn() } as never, config as never);
  return { service, prisma };
}

describe('SessionService: known browsers (D-45)', () => {
  const client = { ip: null, userAgent: IPHONE, deviceToken: DEVICE };

  it('a browser the account knows: no alert, last seen moves on', async () => {
    const { service, prisma } = make({ seen: 1, known: 2 });
    const { newDevice, session } = await service.create('u1', client);
    expect(newDevice).toBe(false);
    expect(session.deviceName).toBe('Safari on iOS');
    expect(prisma.knownDevice.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', tokenHash: `sha256:${DEVICE}` },
      data: { lastSeenAt: expect.any(Date) },
    });
    expect(prisma.knownDevice.createMany).not.toHaveBeenCalled();
  });

  it('a new browser on an account that knows another: alert, and remembered', async () => {
    const { service, prisma } = make({ seen: 0, known: 1 });
    expect((await service.create('u1', client)).newDevice).toBe(true);
    expect(prisma.knownDevice.createMany).toHaveBeenCalledWith({
      data: [{ userId: 'u1', tokenHash: `sha256:${DEVICE}` }],
      skipDuplicates: true,
    });
  });

  it("an account's first browser (sign-up, or the first sign-in since this shipped): remembered, no alert", async () => {
    const { service, prisma } = make({ seen: 0, known: 0 });
    expect((await service.create('u1', client)).newDevice).toBe(false);
    expect(prisma.knownDevice.createMany).toHaveBeenCalled();
  });

  it('no device cookie (organisation and admin sessions, tests): nothing remembered, no alert', async () => {
    const { service, prisma } = make({ seen: 0, known: 3 });
    expect((await service.create('u1', { ip: null, userAgent: IPHONE })).newDevice).toBe(false);
    expect(prisma.knownDevice.updateMany).not.toHaveBeenCalled();
  });
});
