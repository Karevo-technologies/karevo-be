import { Injectable } from '@nestjs/common';
import { Organisation, OrgDocumentType, OrgStatus, Prisma } from '@prisma/client';
import { ActivityService } from '../../activity/activity.service';
import { AppException } from '../../common/errors/app.exception';
import { Page, pageArgs, toPage } from '../../common/pagination/pagination';
import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { OrgReviewOutcome } from '../../mail/templates';
import { PrismaService } from '../../prisma/prisma.service';
import { SecurityLogService } from '../../security/security-log.service';
import { DOCUMENT_META, missingDocuments, toDocumentViews } from '../org/org-documents';
import { OrgInvitesService } from '../org/org-invites.service';
import { RequestAdmin } from './admin-context';
import { AdminAuditService } from './admin-audit.service';
import {
  AdminOrgDetailView,
  AdminOrgView,
  CreateOrgDto,
  InviteOrgAdminDto,
  ListOrgsQueryDto,
  OrgTransition,
  ReasonDto,
  RequestOrgChangesDto,
} from './dto/admin.dto';

/** Which status each transition starts from and moves to. */
const TRANSITIONS: Record<OrgTransition, { from: OrgStatus[]; to: OrgStatus; label: string }> = {
  approve: { from: ['pending', 'rejected'], to: 'verified', label: 'approved' },
  reject: { from: ['pending'], to: 'rejected', label: 'rejected' },
  suspend: { from: ['verified'], to: 'suspended', label: 'suspended' },
  reinstate: { from: ['suspended'], to: 'verified', label: 'reinstated' },
};

type OrgWithCount = Organisation & { _count: { members: number } };

function toAdminOrgView(o: OrgWithCount): AdminOrgView {
  return {
    id: o.id,
    name: o.name,
    kind: o.kind,
    status: o.status,
    statusReason: o.statusReason,
    cacNumber: o.cacNumber,
    email: o.email,
    phone: o.phone,
    authorisedPerson: o.authorisedPerson,
    memberCount: o._count.members,
    submittedAt: o.submittedAt?.toISOString() ?? null,
    createdAt: o.createdAt.toISOString(),
  };
}

const MEMBER_COUNT = { _count: { select: { members: { where: { status: { not: 'removed' as const } } } } } };

/** Organisation onboarding and verification (admin spec §4.2). Roles: super_admin, ops_support. */
@Injectable()
export class AdminOrgsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
    private readonly invites: OrgInvitesService,
    private readonly activity: ActivityService,
    private readonly crypto: CryptoService,
    private readonly mail: MailService,
    private readonly security: SecurityLogService,
  ) {}

  /** Creates an organisation (status pending) and invites its first admin. */
  async create(admin: RequestAdmin, dto: CreateOrgDto): Promise<{ org: AdminOrgView; inviteExpiresAt: string }> {
    await this.assertEmailFree(dto.firstAdmin.email);
    return this.prisma.$transaction(async (tx) => {
      const org = await tx.organisation.create({
        data: {
          name: dto.name,
          kind: dto.kind,
          cacNumber: dto.cacNumber,
          email: dto.email,
          phone: dto.phone,
          authorisedPerson: dto.authorisedPerson,
        },
      });
      const member = await tx.orgMember.create({
        data: { orgId: org.id, name: dto.firstAdmin.name, email: dto.firstAdmin.email, role: 'admin' },
      });
      const invite = await this.invites.issue(member, org.name, tx);
      await this.audit.log(
        admin.id,
        { action: 'org.create', targetType: 'organisation', targetId: org.id, reasonCode: dto.reasonCode, note: dto.note, metadata: { firstAdminEmail: member.email } },
        tx,
      );
      return { org: toAdminOrgView({ ...org, _count: { members: 1 } }), inviteExpiresAt: invite.expiresAt.toISOString() };
    });
  }

  async list(query: ListOrgsQueryDto): Promise<Page<AdminOrgView>> {
    const where: Prisma.OrganisationWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.submitted ? { submittedAt: query.submitted === 'true' ? { not: null } : null } : {}),
      ...(query.q ? { name: { contains: query.q, mode: 'insensitive' } } : {}),
    };
    const rows = await this.prisma.organisation.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: MEMBER_COUNT,
      ...pageArgs(query),
    });
    return toPage(rows, query.limit, toAdminOrgView);
  }

  async get(id: string): Promise<AdminOrgDetailView> {
    const org = await this.prisma.organisation.findUnique({
      where: { id },
      include: {
        ...MEMBER_COUNT,
        members: { where: { status: { not: 'removed' } }, orderBy: { createdAt: 'asc' } },
        documents: { select: DOCUMENT_META },
      },
    });
    if (!org) throw AppException.notFound('Organisation');
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [pendingRequests, activeConsents, recordsIssued, recordAccesses30d] = await Promise.all([
      this.prisma.consentRequest.count({ where: { orgId: id, status: 'pending' } }),
      this.prisma.consentRequest.count({ where: { orgId: id, status: 'active', expiresAt: { gt: new Date() } } }),
      this.prisma.healthRecord.count({ where: { issuedById: id } }),
      this.prisma.recordAccessEvent.count({ where: { orgId: id, accessedAt: { gte: since } } }),
    ]);
    return {
      ...toAdminOrgView(org),
      reviewMessage: org.reviewMessage,
      documents: toDocumentViews(org.kind, org.documents),
      members: org.members.map((m) => ({
        id: m.id,
        name: m.name,
        email: m.email,
        role: m.role,
        status: m.status,
        activatedAt: m.activatedAt ? m.activatedAt.toISOString() : null,
        twoFactorEnabled: !!m.totpConfirmedAt,
      })),
      stats: { pendingRequests, activeConsents, recordsIssued, recordAccesses30d },
    };
  }

  /**
   * Clears a staff member's two-factor, for someone who lost their phone and
   * has no organisation admin to do it (usually the only admin). They're
   * signed out everywhere and set it up again after their password (D-42).
   * Super admins only; check who is asking before doing this.
   */
  async resetMemberTwoFactor(admin: RequestAdmin, orgId: string, memberId: string, dto: ReasonDto): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const member = await tx.orgMember.findFirst({ where: { id: memberId, orgId, status: { not: 'removed' } } });
      if (!member) throw AppException.notFound('Member');
      if (!member.totpConfirmedAt && !member.totpSecretEnc) throw AppException.conflict("Two-factor isn't on for this person.");
      await tx.orgMember.update({ where: { id: memberId }, data: { totpSecretEnc: null, totpConfirmedAt: null, twoFactorLastStep: null } });
      await tx.orgBackupCode.deleteMany({ where: { memberId } });
      await tx.orgSession.updateMany({ where: { memberId, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.activity.recordOrg(orgId, null, 'Two-Factor Reset', `Karevo reset two-factor sign-in for ${member.name}`, 'info', tx);
      await this.audit.log(
        admin.id,
        { action: 'org.member_mfa_reset', targetType: 'org_member', targetId: memberId, reasonCode: dto.reasonCode, note: dto.note, metadata: { orgId } },
        tx,
      );
      await this.security.record(
        { realm: 'org', event: 'mfa_disabled', outcome: 'success', actorId: memberId, orgId, reason: 'reset_by_karevo', metadata: { resetBy: admin.id } },
        tx,
      );
    });
  }

  /**
   * Approve, reject, suspend or reinstate. Suspension and rejection also end
   * every staff session, so access stops at once (admin spec §4.5).
   */
  async transition(admin: RequestAdmin, id: string, action: OrgTransition, dto: ReasonDto): Promise<AdminOrgView> {
    const rule = TRANSITIONS[action];
    const org = await this.prisma.$transaction(async (tx) => {
      const current = await tx.organisation.findUnique({ where: { id }, include: { documents: { select: { type: true } } } });
      if (!current) throw AppException.notFound('Organisation');
      if (!rule.from.includes(current.status)) {
        throw AppException.conflict(`An organisation that is ${current.status} cannot be ${rule.label}.`);
      }
      // Nobody is approved without documents (D-36). Reinstating a suspended organisation doesn't need them again.
      if (action === 'approve' && (!current.submittedAt || missingDocuments(current.kind, current.documents).length)) {
        throw AppException.conflict("This organisation hasn't submitted its documents yet, so it can't be approved.");
      }
      // Conditional on the status and submission just read, so two admins acting at once cannot both apply.
      const { count } = await tx.organisation.updateMany({
        where: { id, status: current.status, submittedAt: current.submittedAt },
        data: { status: rule.to, verified: rule.to === 'verified', statusReason: dto.note ?? dto.reasonCode },
      });
      if (count !== 1) throw AppException.conflict('This organisation was changed by someone else. Reload and try again.');

      if (rule.to === 'suspended' || rule.to === 'rejected') {
        await tx.orgSession.updateMany({ where: { member: { orgId: id }, revokedAt: null }, data: { revokedAt: new Date() } });
      }
      await this.audit.log(admin.id, { action: `org.${action}`, targetType: 'organisation', targetId: id, reasonCode: dto.reasonCode, note: dto.note, metadata: { from: current.status, to: rule.to } }, tx);
      await this.activity.recordOrg(id, null, 'Status Changed', `Karevo ${rule.label} this organisation`, 'info', tx);
      return tx.organisation.findUniqueOrThrow({ where: { id }, include: MEMBER_COUNT });
    });
    if (action === 'approve') this.notifyAdmins(org, 'approved');
    if (action === 'reject') this.notifyAdmins(org, 'rejected');
    return toAdminOrgView(org);
  }

  /** Unlocks the documents and tells the organisation what to fix. Also reopens a rejected organisation. */
  async requestChanges(admin: RequestAdmin, id: string, dto: RequestOrgChangesDto): Promise<AdminOrgView> {
    const org = await this.prisma.$transaction(async (tx) => {
      const current = await tx.organisation.findUnique({ where: { id } });
      if (!current) throw AppException.notFound('Organisation');
      if (current.status !== 'rejected' && !(current.status === 'pending' && current.submittedAt)) {
        throw AppException.conflict('You can ask for changes once an organisation has submitted its documents.');
      }
      const { count } = await tx.organisation.updateMany({
        where: { id, status: current.status, submittedAt: current.submittedAt },
        data: { status: 'pending', submittedAt: null, reviewMessage: dto.message, statusReason: dto.reasonCode },
      });
      if (count !== 1) throw AppException.conflict('This organisation was changed by someone else. Reload and try again.');
      await this.audit.log(
        admin.id,
        {
          action: 'org.request_changes',
          targetType: 'organisation',
          targetId: id,
          reasonCode: dto.reasonCode,
          note: dto.message,
          metadata: { from: current.status, to: 'pending' },
        },
        tx,
      );
      await this.activity.recordOrg(id, null, 'Changes Requested', 'Karevo asked for a change to your documents', 'pending', tx);
      return tx.organisation.findUniqueOrThrow({ where: { id }, include: MEMBER_COUNT });
    });
    this.notifyAdmins(org, 'changes', dto.message);
    return toAdminOrgView(org);
  }

  /** One uploaded document, decrypted. Every view is logged, because it can hold someone's ID. */
  async document(admin: RequestAdmin, id: string, type: OrgDocumentType): Promise<{ mimeType: string; data: Buffer }> {
    const doc = await this.prisma.orgDocument.findUnique({ where: { orgId_type: { orgId: id, type } } });
    if (!doc) throw AppException.notFound('Document');
    const data = this.crypto.decryptBytes(doc.dataEnc);
    await this.audit.log(admin.id, {
      action: 'org.document_view',
      targetType: 'organisation',
      targetId: id,
      reasonCode: 'compliance_review',
      metadata: { type, uploadedAt: doc.uploadedAt.toISOString() },
    });
    return { mimeType: doc.mimeType, data };
  }

  /** Emails the organisation's admins once a decision is saved. A failed email doesn't undo the decision. */
  private notifyAdmins(org: { id: string; name: string }, outcome: OrgReviewOutcome, message?: string) {
    this.mail.sendInBackground('organisation review', async () => {
      const admins = await this.prisma.orgMember.findMany({
        where: { orgId: org.id, role: 'admin', status: 'active' },
        select: { email: true, name: true },
      });
      await Promise.all(admins.map((a) => this.mail.sendOrgReview(a.email, a.name, org.name, outcome, message)));
    });
  }

  /** Invites another admin for an organisation, e.g. when its only admin has left. */
  async inviteAdmin(admin: RequestAdmin, id: string, dto: InviteOrgAdminDto): Promise<{ inviteExpiresAt: string }> {
    await this.assertEmailFree(dto.email);
    return this.prisma.$transaction(async (tx) => {
      const org = await tx.organisation.findUnique({ where: { id } });
      if (!org) throw AppException.notFound('Organisation');
      const member = await tx.orgMember.create({ data: { orgId: id, name: dto.name, email: dto.email, role: 'admin' } });
      const invite = await this.invites.issue(member, org.name, tx);
      await this.audit.log(admin.id, { action: 'org.invite_admin', targetType: 'organisation', targetId: id, reasonCode: dto.reasonCode, note: dto.note, metadata: { email: dto.email } }, tx);
      return { inviteExpiresAt: invite.expiresAt.toISOString() };
    });
  }

  private async assertEmailFree(email: string) {
    const taken = await this.prisma.orgMember.findUnique({ where: { email }, select: { id: true } });
    if (taken) throw AppException.conflict('Someone with this email already has a Karevo organisation account.');
  }
}
