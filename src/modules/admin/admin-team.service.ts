import { Injectable } from '@nestjs/common';
import { AdminUser, Prisma } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { SecurityLogService } from '../../security/security-log.service';
import { PasswordPolicyService } from '../auth/password-policy';
import { ADMIN_SESSION, RequestAdmin } from './admin-context';
import { AdminAuditService } from './admin-audit.service';
import {
  AcceptAdminInviteDto,
  AdminInviteResult,
  AdminTeamMemberView,
  ChangeAdminPasswordDto,
  InviteAdminDto,
} from './dto/admin.dto';

type Db = PrismaService | Prisma.TransactionClient;

/** Audit reason code for team changes made by a super admin. */
const TEAM_REASON = 'team';

/**
 * Karevo staff accounts: super admins invite admins from the Team page, the
 * invitee sets a password from the emailed link and sets up MFA on first sign-in.
 *
 * An invited admin's passwordHash is '' until the invite is accepted, so it
 * can never match a password and tells "never set up" apart from "disabled".
 */
@Injectable()
export class AdminTeamService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly audit: AdminAuditService,
    private readonly passwordPolicy: PasswordPolicyService,
    private readonly security: SecurityLogService,
    private readonly mail: MailService,
  ) {}

  async list(): Promise<AdminTeamMemberView[]> {
    const admins = await this.prisma.adminUser.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return admins.map(toTeamView);
  }

  async invite(me: RequestAdmin, dto: InviteAdminDto): Promise<AdminInviteResult> {
    const existing = await this.prisma.adminUser.findUnique({ where: { email: dto.email } });
    if (existing) throw AppException.conflict('An admin with this email already exists.');

    return this.prisma.$transaction(async (tx) => {
      const admin = await tx.adminUser.create({
        data: { email: dto.email, name: dto.name, role: dto.role, status: 'invited', passwordHash: '' },
      });
      const expiresAt = await this.issueInvite(admin, tx);
      await this.audit.log(
        me.id,
        { action: 'admin.invite', targetType: 'admin', targetId: admin.id, reasonCode: TEAM_REASON, metadata: { role: dto.role } },
        tx,
      );
      return { admin: toTeamView(admin), inviteExpiresAt: expiresAt.toISOString() };
    });
  }

  async resendInvite(me: RequestAdmin, id: string): Promise<{ inviteExpiresAt: string }> {
    const admin = await this.find(id);
    if (admin.status !== 'invited') throw AppException.conflict('This admin has already accepted their invite.');
    return this.prisma.$transaction(async (tx) => {
      const expiresAt = await this.issueInvite(admin, tx);
      await this.audit.log(me.id, { action: 'admin.invite_resent', targetType: 'admin', targetId: admin.id, reasonCode: TEAM_REASON }, tx);
      return { inviteExpiresAt: expiresAt.toISOString() };
    });
  }

  /** Blocks sign-in and ends every session at once. For an invited admin it also cancels the link. */
  async disable(me: RequestAdmin, id: string): Promise<AdminTeamMemberView> {
    if (id === me.id) throw AppException.conflict("You can't disable your own account.");
    const admin = await this.find(id);
    if (admin.status === 'disabled') return toTeamView(admin);
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const updated = await tx.adminUser.update({ where: { id }, data: { status: 'disabled' } });
      await tx.adminSession.updateMany({ where: { adminId: id, revokedAt: null }, data: { revokedAt: now } });
      await tx.adminInvite.updateMany({ where: { adminId: id, usedAt: null }, data: { usedAt: now } });
      await this.audit.log(me.id, { action: 'admin.disable', targetType: 'admin', targetId: id, reasonCode: TEAM_REASON }, tx);
      return toTeamView(updated);
    });
  }

  /** Re-enables a disabled admin. One who never accepted their invite goes back to invited (send a new link). */
  async enable(me: RequestAdmin, id: string): Promise<AdminTeamMemberView> {
    const admin = await this.find(id);
    if (admin.status !== 'disabled') return toTeamView(admin);
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.adminUser.update({
        where: { id },
        data: { status: admin.passwordHash ? 'active' : 'invited' },
      });
      await this.audit.log(me.id, { action: 'admin.enable', targetType: 'admin', targetId: id, reasonCode: TEAM_REASON }, tx);
      return toTeamView(updated);
    });
  }

  /** For a lost phone: the admin scans a new QR on their next sign-in. Ends their sessions. */
  async resetMfa(me: RequestAdmin, id: string): Promise<AdminTeamMemberView> {
    if (id === me.id) throw AppException.conflict("Another super admin has to reset your authenticator.");
    await this.find(id);
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.adminUser.update({
        where: { id },
        data: { totpSecretEnc: null, totpConfirmedAt: null, twoFactorLastStep: null },
      });
      await tx.adminSession.updateMany({ where: { adminId: id, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.audit.log(me.id, { action: 'admin.mfa_reset', targetType: 'admin', targetId: id, reasonCode: TEAM_REASON }, tx);
      return toTeamView(updated);
    });
  }

  async changeRole(me: RequestAdmin, id: string, role: AdminUser['role']): Promise<AdminTeamMemberView> {
    if (id === me.id) throw AppException.conflict("You can't change your own role.");
    const admin = await this.find(id);
    if (admin.role === role) return toTeamView(admin);
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.adminUser.update({ where: { id }, data: { role } });
      await this.audit.log(
        me.id,
        { action: 'admin.role_change', targetType: 'admin', targetId: id, reasonCode: TEAM_REASON, metadata: { from: admin.role, to: role } },
        tx,
      );
      return toTeamView(updated);
    });
  }

  /** Public: sets the password from an invite link. The admin then signs in and sets up MFA. */
  async acceptInvite(dto: AcceptAdminInviteDto): Promise<{ email: string }> {
    const invalid = () => AppException.validation({ token: 'This invite link is invalid or has expired. Ask for a new one.' });
    const invite = await this.prisma.adminInvite.findUnique({
      where: { tokenHash: this.crypto.sha256(dto.token) },
      include: { admin: true },
    });
    const now = new Date();
    if (!invite || invite.usedAt || invite.expiresAt <= now || invite.admin.status !== 'invited') throw invalid();
    await this.assertStrong(dto.password, 'password');

    const passwordHash = await this.crypto.hashSecret(dto.password);
    await this.prisma.$transaction(async (tx) => {
      // Conditional update: two concurrent accepts of one link succeed at most once.
      const used = await tx.adminInvite.updateMany({ where: { id: invite.id, usedAt: null }, data: { usedAt: now } });
      if (used.count !== 1) throw invalid();
      await tx.adminUser.update({ where: { id: invite.adminId }, data: { passwordHash, status: 'active' } });
      await this.audit.log(invite.adminId, { action: 'admin.invite_accepted', targetType: 'admin', targetId: invite.adminId, reasonCode: TEAM_REASON }, tx);
    });
    return { email: invite.admin.email };
  }

  /** Signed-in admin changes their own password. Their other sessions are signed out. */
  async changePassword(me: RequestAdmin, dto: ChangeAdminPasswordDto): Promise<void> {
    const admin = await this.find(me.id);
    if (!(await this.crypto.verifySecret(admin.passwordHash, dto.currentPassword))) {
      throw AppException.validation({ currentPassword: 'Your current password is wrong.' });
    }
    if (dto.newPassword === dto.currentPassword) {
      throw AppException.validation({ newPassword: 'Choose a password different from your current one.' });
    }
    await this.assertStrong(dto.newPassword, 'newPassword');
    const passwordHash = await this.crypto.hashSecret(dto.newPassword);
    await this.prisma.$transaction(async (tx) => {
      await tx.adminUser.update({ where: { id: me.id }, data: { passwordHash } });
      await tx.adminSession.updateMany({
        where: { adminId: me.id, revokedAt: null, id: { not: me.sessionId } },
        data: { revokedAt: new Date() },
      });
      await this.audit.log(me.id, { action: 'admin.password_change', targetType: 'admin', targetId: me.id, reasonCode: 'auth' }, tx);
      await this.security.record({ realm: 'admin', event: 'password_changed', outcome: 'success', actorId: me.id }, tx);
    });
  }

  /**
   * Creates a fresh invite and emails the link. Only the newest link works, and
   * only the token's SHA-256 is stored. The link sets the account's password, so
   * it goes only to the invitee's inbox, never back to the super admin (D-26).
   * If the email can't be sent this throws and the caller's transaction undoes
   * the invite.
   */
  private async issueInvite(admin: { id: string; name: string; email: string }, db: Db): Promise<Date> {
    const token = this.crypto.randomToken();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ADMIN_SESSION.inviteTtlMs);
    await db.adminInvite.updateMany({ where: { adminId: admin.id, usedAt: null }, data: { usedAt: now } });
    await db.adminInvite.create({ data: { adminId: admin.id, tokenHash: this.crypto.sha256(token), expiresAt } });
    await this.mail.sendAdminInvite(admin.email, admin.name, token);
    return expiresAt;
  }

  private async assertStrong(password: string, field: string) {
    if (await this.passwordPolicy.isBreached(password)) {
      throw AppException.validation({ [field]: 'This password is too common or has appeared in a data breach. Choose another.' });
    }
  }

  private async find(id: string): Promise<AdminUser> {
    const admin = await this.prisma.adminUser.findUnique({ where: { id } });
    if (!admin) throw AppException.notFound('Admin');
    return admin;
  }
}

function toTeamView(a: AdminUser): AdminTeamMemberView {
  return {
    id: a.id,
    email: a.email,
    name: a.name,
    role: a.role,
    status: a.status,
    mfaEnabled: !!a.totpConfirmedAt,
    lastLoginAt: a.lastLoginAt?.toISOString() ?? null,
    createdAt: a.createdAt.toISOString(),
  };
}
