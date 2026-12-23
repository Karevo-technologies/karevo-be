import { Injectable } from '@nestjs/common';
import { LegalAudience, LegalVersion, Prisma } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { PrismaService } from '../../prisma/prisma.service';
import { LegalVersionView } from './dto/support.dto';
import { Requester } from './support-tickets.service';

type Db = PrismaService | Prisma.TransactionClient;

/**
 * Terms of Service and Privacy Policy versions. The newest published version of
 * each document for an audience is current; anyone who hasn't accepted it is
 * asked to in the app. Acceptances are kept for every version (who, which, when).
 */
@Injectable()
export class LegalService {
  constructor(private readonly prisma: PrismaService) {}

  /** The current version of each document for this account, with when they accepted it. */
  async status(req: Requester): Promise<LegalVersionView[]> {
    const current = await this.current(audienceOf(req));
    if (!current.length) return [];
    const accepted = await this.prisma.legalAcceptance.findMany({
      where: { versionId: { in: current.map((v) => v.id) }, ...account(req) },
    });
    const at = new Map(accepted.map((a) => [a.versionId, a.acceptedAt]));
    return current.map((v) => ({
      id: v.id,
      document: v.document,
      version: v.version,
      summary: v.summary,
      body: v.body,
      publishedAt: v.publishedAt.toISOString(),
      acceptedAt: at.get(v.id)?.toISOString() ?? null,
    }));
  }

  /** Accepts current versions only: an old or another audience's version is refused. */
  async accept(req: Requester, versionIds: string[]): Promise<LegalVersionView[]> {
    const current = new Set((await this.current(audienceOf(req))).map((v) => v.id));
    const ids = [...new Set(versionIds)];
    if (!ids.every((id) => current.has(id))) {
      throw AppException.conflict('These terms have changed since you opened them. Reload the page to read the latest version.');
    }
    await this.prisma.legalAcceptance.createMany({
      data: ids.map((versionId) => ({ versionId, ...account(req) })),
      skipDuplicates: true,
    });
    return this.status(req);
  }

  /** At sign-up, after the person ticked "I agree": records every current version for their audience. */
  async acceptCurrent(req: Requester, db: Db = this.prisma): Promise<void> {
    const current = await this.current(audienceOf(req), db);
    if (!current.length) return;
    await db.legalAcceptance.createMany({
      data: current.map((v) => ({ versionId: v.id, ...account(req) })),
      skipDuplicates: true,
    });
  }

  /** Newest version of each document for the audience. */
  async current(audience: LegalAudience, db: Db = this.prisma): Promise<LegalVersion[]> {
    const rows = await db.legalVersion.findMany({
      where: { audience },
      orderBy: { publishedAt: 'desc' },
      distinct: ['document'],
    });
    return rows.sort((a, b) => a.document.localeCompare(b.document));
  }
}

export function audienceOf(req: Requester): LegalAudience {
  return req.kind === 'patient' ? 'patients' : 'orgs';
}

function account(req: Requester): { userId: string } | { memberId: string } {
  return req.kind === 'patient' ? { userId: req.userId } : { memberId: req.memberId };
}
