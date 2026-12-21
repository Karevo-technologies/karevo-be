import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Page, pageArgs, toPage } from '../../common/pagination/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { SecurityLogService } from '../../security/security-log.service';
import { RequestAdmin } from './admin-context';
import { AdminAuditService } from './admin-audit.service';
import { SecurityEventsQueryDto, SecurityEventView, SecuritySummaryView } from './dto/admin.dto';

const SUMMARY_TTL_MS = 60_000;
const DAY = 24 * 60 * 60 * 1000;
/** Failures from one IP or against one address in a day before it is flagged. */
const FLAG_AT = 5;

/**
 * The security log, read by Compliance & Security (docs/DECISIONS.md, D-38).
 * Looking someone up (by address, IP or account) is itself written to the admin
 * action log, as patient lookups are.
 */
@Injectable()
export class AdminSecurityService {
  private summaryCache?: { at: number; value: SecuritySummaryView };

  constructor(
    private readonly prisma: PrismaService,
    private readonly security: SecurityLogService,
    private readonly audit: AdminAuditService,
  ) {}

  async events(admin: RequestAdmin, query: SecurityEventsQueryDto): Promise<Page<SecurityEventView>> {
    const where: Prisma.SecurityEventWhereInput = {
      ...(query.realm ? { realm: query.realm } : {}),
      ...(query.event ? { event: query.event } : {}),
      ...(query.outcome ? { outcome: query.outcome } : query.problems ? { outcome: { in: ['failure', 'blocked'] } } : {}),
      ...(query.email ? await this.byEmail(query.email) : {}),
      ...(query.ip ? { ip: query.ip } : {}),
      ...(query.actorId ? { actorId: query.actorId } : {}),
      ...(query.from || query.to
        ? { occurredAt: { ...(query.from ? { gte: new Date(query.from) } : {}), ...(query.to ? { lte: new Date(query.to) } : {}) } }
        : {}),
    };

    const lookup = query.email ? 'email' : query.ip ? 'ip' : query.actorId ? 'account' : null;
    if (lookup && !query.cursor) {
      await this.audit.log(admin.id, {
        action: 'audit.security_search',
        targetType: lookup,
        // The address itself stays out of the admin log too: only its lookup key.
        targetId: query.email ? this.security.emailHash(query.email).slice(0, 16) : (query.ip ?? query.actorId)!,
        reasonCode: 'compliance_review',
      });
    }

    const rows = await this.prisma.securityEvent.findMany({ where, orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }], ...pageArgs(query) });
    const actors = await this.actors(rows);
    return toPage(rows, query.limit, (e) => ({
      id: e.id,
      occurredAt: e.occurredAt.toISOString(),
      realm: e.realm,
      event: e.event,
      outcome: e.outcome,
      actor: e.actorId ? (actors.get(e.actorId) ?? { id: e.actorId, label: 'Deleted account', detail: null }) : null,
      emailHint: e.emailHint,
      ip: e.ip,
      forwardedFor: e.forwardedFor,
      device: e.device,
      path: e.path,
      reason: e.reason,
      sessionId: e.sessionId,
    }));
  }

  /** Entries where the address was typed, and every entry about the accounts that use it. */
  private async byEmail(email: string): Promise<Prisma.SecurityEventWhereInput> {
    const [patients, members, admins] = await Promise.all([
      this.prisma.user.findMany({ where: { email }, select: { id: true } }),
      this.prisma.orgMember.findMany({ where: { email }, select: { id: true } }),
      this.prisma.adminUser.findMany({ where: { email }, select: { id: true } }),
    ]);
    const ids = [...patients, ...members, ...admins].map((a) => a.id);
    return { OR: [{ emailHash: this.security.emailHash(email) }, ...(ids.length ? [{ actorId: { in: ids } }] : [])] };
  }

  /** The last 24 hours at a glance, cached for a minute. */
  async summary(): Promise<SecuritySummaryView> {
    if (this.summaryCache && Date.now() - this.summaryCache.at < SUMMARY_TTL_MS) return this.summaryCache.value;
    const since = new Date(Date.now() - DAY);
    const recent = { occurredAt: { gte: since } };

    const [byEvent, ips, addresses] = await Promise.all([
      this.prisma.securityEvent.groupBy({ by: ['event'], where: recent, _count: { _all: true } }),
      this.prisma.securityEvent.groupBy({
        by: ['ip'],
        where: { ...recent, outcome: 'failure', ip: { not: null } },
        _count: { _all: true },
        orderBy: { _count: { ip: 'desc' } },
        take: 5,
      }),
      this.prisma.securityEvent.groupBy({
        by: ['emailHint'],
        where: { ...recent, event: { in: ['sign_in_failed', 'mfa_failed', 'email_code_failed'] }, emailHint: { not: null } },
        _count: { _all: true },
        orderBy: { _count: { emailHint: 'desc' } },
        take: 5,
      }),
    ]);
    const count = (...events: string[]) => byEvent.filter((g) => events.includes(g.event)).reduce((n, g) => n + g._count._all, 0);

    const value: SecuritySummaryView = {
      since: since.toISOString(),
      signIns: count('sign_in'),
      failedSignIns: count('sign_in_failed', 'mfa_failed', 'email_code_failed'),
      rateLimited: count('rate_limited'),
      tokenReuse: count('session_reuse_detected'),
      accessDenied: count('access_denied'),
      passwordResets: count('password_reset_completed'),
      flaggedIps: ips.filter((g) => g._count._all >= FLAG_AT).map((g) => ({ ip: g.ip!, failures: g._count._all })),
      flaggedAccounts: addresses.filter((g) => g._count._all >= FLAG_AT).map((g) => ({ emailHint: g.emailHint!, failures: g._count._all })),
    };
    this.summaryCache = { at: Date.now(), value };
    return value;
  }

  /** Who each event is about: a Karevo ID for patients, name and organisation for staff, name for admins. */
  private async actors(rows: { realm: string; actorId: string | null }[]) {
    const ids = (realm: string) => [...new Set(rows.filter((r) => r.realm === realm && r.actorId).map((r) => r.actorId!))];
    const [patients, members, admins] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: ids('patient') } }, select: { id: true, karevoId: true } }),
      this.prisma.orgMember.findMany({ where: { id: { in: ids('org') } }, select: { id: true, name: true, org: { select: { name: true } } } }),
      this.prisma.adminUser.findMany({ where: { id: { in: ids('admin') } }, select: { id: true, name: true, role: true } }),
    ]);
    const map = new Map<string, { id: string; label: string; detail: string | null }>();
    for (const p of patients) map.set(p.id, { id: p.id, label: p.karevoId, detail: 'Patient' });
    for (const m of members) map.set(m.id, { id: m.id, label: m.name, detail: m.org.name });
    for (const a of admins) map.set(a.id, { id: a.id, label: a.name, detail: 'Karevo admin' });
    return map;
  }
}
