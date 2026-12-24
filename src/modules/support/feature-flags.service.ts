import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { PrismaService } from '../../prisma/prisma.service';

type Db = PrismaService | Prisma.TransactionClient;

/**
 * Every switch the super admin Support page can flip. The API enforces each one
 * itself, so turning a switch off can't be bypassed by an old app or a direct
 * API call. A flag with no database row uses its default.
 */
export const FEATURE_FLAGS = {
  patient_signup: {
    label: 'Patient sign-ups',
    description: 'New patients can create an account, with email or Google. Existing patients can always sign in.',
    paused: 'New sign-ups are paused for a short while. Please try again later.',
    default: true,
  },
  org_signup: {
    label: 'Organisation registration',
    description: 'New organisations can register. Existing organisations and invited staff are not affected.',
    paused: 'New organisation registrations are paused for a short while. Please try again later.',
    default: true,
  },
  support_requests: {
    label: 'New support requests',
    description: 'Patients and organisation staff can open new support requests. Replies on open requests still work.',
    paused: "New support requests are paused for a short while. Please try again later, or reply on a request you've already opened.",
    default: true,
  },
  health_news: {
    label: 'Health news in the Feed',
    description:
      "Patients see the latest stories from NAFDAC, Nigeria Health Watch, Premium Times, Punch Healthwise, WHO Africa and UN News in their Feed. Karevo's own posts always show.",
    paused: 'Health news is switched off for now.',
    default: true,
  },
} as const;

export type FeatureFlagKey = keyof typeof FEATURE_FLAGS;
export const FEATURE_FLAG_KEYS = Object.keys(FEATURE_FLAGS) as FeatureFlagKey[];

export interface FeatureFlagState {
  key: FeatureFlagKey;
  enabled: boolean;
  updatedAt: Date | null;
  updatedByName: string | null;
}

@Injectable()
export class FeatureFlagsService {
  constructor(private readonly prisma: PrismaService) {}

  async isOn(key: FeatureFlagKey, db: Db = this.prisma): Promise<boolean> {
    const row = await db.featureFlag.findUnique({ where: { key }, select: { enabled: true } });
    return row ? row.enabled : FEATURE_FLAGS[key].default;
  }

  /** Throws 503 FEATURE_PAUSED, with a message people can read, when the flag is off. */
  async assertOn(key: FeatureFlagKey): Promise<void> {
    if (!(await this.isOn(key))) {
      throw new AppException(HttpStatus.SERVICE_UNAVAILABLE, ErrorCode.FEATURE_PAUSED, FEATURE_FLAGS[key].paused);
    }
  }

  async list(): Promise<FeatureFlagState[]> {
    const rows = await this.prisma.featureFlag.findMany({ include: { updatedBy: { select: { name: true } } } });
    const byKey = new Map(rows.map((r) => [r.key, r]));
    return FEATURE_FLAG_KEYS.map((key) => {
      const row = byKey.get(key);
      return {
        key,
        enabled: row ? row.enabled : FEATURE_FLAGS[key].default,
        updatedAt: row?.updatedAt ?? null,
        updatedByName: row?.updatedBy?.name ?? null,
      };
    });
  }

  set(key: FeatureFlagKey, enabled: boolean, adminId: string, db: Db = this.prisma) {
    return db.featureFlag.upsert({
      where: { key },
      create: { key, enabled, updatedById: adminId },
      update: { enabled, updatedById: adminId },
    });
  }
}
