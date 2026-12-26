import { CryptoService } from '../crypto/crypto.service';
import { PrismaService } from '../prisma/prisma.service';
import { DataExportJob } from './data-export.job';
import { DataExportQueue } from './data-export.queue';

describe('DataExportJob', () => {
  let prisma: { dataExportJob: { findMany: jest.Mock } };
  let queue: DataExportQueue;
  let job: DataExportJob;

  beforeEach(() => {
    prisma = { dataExportJob: { findMany: jest.fn(async () => []) } };
    queue = new DataExportQueue();
    job = new DataExportJob(prisma as unknown as PrismaService, {} as CryptoService, queue);
  });

  it('checks once after a restart, then only when an export is queued', async () => {
    await job.run();
    expect(prisma.dataExportJob.findMany).toHaveBeenCalledTimes(1);

    await job.run();
    await job.run();
    expect(prisma.dataExportJob.findMany).toHaveBeenCalledTimes(1);

    queue.notify();
    await job.run();
    expect(prisma.dataExportJob.findMany).toHaveBeenCalledTimes(2);
  });

  it('looks again after a full batch, after a failure, and on the hourly sweep', async () => {
    const full = Array.from({ length: 10 }, (_, i) => ({ id: `job-${i}`, userId: `user-${i}` }));
    prisma.dataExportJob.findMany.mockResolvedValueOnce(full);
    jest.spyOn(job as never, 'processJob').mockImplementation((async () => undefined) as never);
    await job.run();
    await job.run();
    expect(prisma.dataExportJob.findMany).toHaveBeenCalledTimes(2);

    prisma.dataExportJob.findMany.mockRejectedValueOnce(new Error('database unreachable'));
    jest.spyOn((job as unknown as { logger: { error: jest.Mock } }).logger, 'error').mockImplementation(() => undefined);
    queue.notify();
    await job.run();
    await job.run();
    expect(prisma.dataExportJob.findMany).toHaveBeenCalledTimes(4);

    await job.run();
    expect(prisma.dataExportJob.findMany).toHaveBeenCalledTimes(4);
    job.sweep();
    await job.run();
    expect(prisma.dataExportJob.findMany).toHaveBeenCalledTimes(5);
  });
});
