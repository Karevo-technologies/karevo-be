import { PrismaService } from '../prisma/prisma.service';
import { HealthController } from './health.controller';

describe('HealthController', () => {
  const res = () => ({ status: jest.fn() }) as never;

  it('checks the database on /health', async () => {
    const prisma = { $queryRaw: jest.fn(async () => [{ '?column?': 1 }]) };
    const health = new HealthController(prisma as unknown as PrismaService);
    expect(await health.check(res())).toEqual({ status: 'ok', database: 'ok' });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('answers /health/live without touching the database, so it can pause', () => {
    const prisma = { $queryRaw: jest.fn() };
    const health = new HealthController(prisma as unknown as PrismaService);
    expect(health.live()).toEqual({ status: 'ok' });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});
