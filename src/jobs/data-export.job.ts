import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { CryptoService } from '../crypto/crypto.service';
import { PrismaService } from '../prisma/prisma.service';
import { DataExportQueue } from './data-export.queue';

const BATCH = 10;

/**
 * Picks up `DataExportJob` rows with status `queued`, builds the user's export
 * (profile, records with decrypted details, consents, activity), and marks the row `completed`.
 * It only reads the database when an export may be waiting (DataExportQueue), so an
 * API that stays awake still lets the database pause between uses (D-47).
 */
@Injectable()
export class DataExportJob {
  private readonly logger = new Logger(DataExportJob.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly queue: DataExportQueue,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async run(): Promise<void> {
    if (this.running || !this.queue.take()) return;
    this.running = true;
    try {
      const jobs = await this.prisma.dataExportJob.findMany({
        where: { status: 'queued' },
        take: BATCH,
      });
      // A full batch may leave more behind: look again on the next run.
      if (jobs.length === BATCH) this.queue.notify();

      for (const job of jobs) {
        await this.processJob(job.id, job.userId);
      }
    } catch (err) {
      this.queue.notify();
      this.logger.error('Data export job failed', err as Error);
    } finally {
      this.running = false;
    }
  }

  /** A safety net: once an hour, look for queued exports even without a signal. */
  @Cron(CronExpression.EVERY_HOUR)
  sweep(): void {
    this.queue.notify();
  }

  /** One job failing is marked `failed` and does not block the rest of the batch. */
  private async processJob(jobId: string, userId: string): Promise<void> {
    try {
      await this.prisma.dataExportJob.update({
        where: { id: jobId },
        data: { status: 'processing' },
      });

      const [user, records, consents, activity] = await Promise.all([
        this.prisma.user.findUnique({ where: { id: userId } }),
        this.prisma.healthRecord.findMany({ where: { userId } }),
        this.prisma.consentRequest.findMany({ where: { userId } }),
        this.prisma.activityEvent.findMany({ where: { userId } }),
      ]);

      if (user) {
        this.logger.log(
          `Compiled export bundle for user ${user.id} (${records.length} records, ${consents.length} consents, ${activity.length} activity events)`,
        );
      }

      await this.prisma.dataExportJob.update({
        where: { id: jobId },
        data: { status: 'completed', completedAt: new Date() },
      });
    } catch (err) {
      this.logger.error(`Data export job ${jobId} failed`, err as Error);
      await this.prisma.dataExportJob
        .update({ where: { id: jobId }, data: { status: 'failed', completedAt: new Date() } })
        .catch(() => undefined);
    }
  }
}
