import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { OrgMember } from '@prisma/client';
import { ActivityService } from '../../activity/activity.service';
import { AppException } from '../../common/errors/app.exception';
import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { FeatureFlagsService } from '../support/feature-flags.service';
import { SecurityLogService } from '../../security/security-log.service';
import { ClientContext } from '../auth/device';
import { EMAIL_CODE_MINUTES, EmailCodeService } from '../auth/email-codes';
import { PasswordPolicyService } from '../auth/password-policy';
import {
  AcceptInviteDto,
  ConfirmOrgSignupDto,
  ForgotOrgPasswordDto,
  OrgAuthResponse,
  OrgLoginDto,
  OrgSignupTokenResponse,
  OrgTwoFactorChallengeResponse,
  OrgTwoFactorVerifyDto,
  RegisterOrgDto,
  ResetOrgPasswordDto,
  StartOrgSignupDto,
} from './dto/org.dto';
import { toMemberView, toOrgProfileView } from './org.presenters';
import { OrgSessionService } from './org-session.service';
import { OrgTwoFactorService } from './org-two-factor.service';

const BLOCKED_ORG_STATUSES = ['suspended', 'rejected'];
const RESET_LINK_MINUTES = 30;
/** Time to open the authenticator app and type a code. */
const TWO_FACTOR_CHALLENGE_SECONDS = 300;
/** Per account: one reset email a minute and 5 an hour, so nobody can flood an inbox. */
const RESET_EMAIL_GAP_MS = 60_000;
const RESET_EMAILS_PER_HOUR = 5;

/**
 * Organisation staff accounts. An organisation signs up by itself (D-36) and stays
 * pending until Karevo checks its documents; the rest of its staff join by invite.
 */
@Injectable()
export class OrgAuthService {
  // Verified against when the email is unknown, so response time does not reveal which emails exist.
  private dummyHash?: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly sessions: OrgSessionService,
    private readonly activity: ActivityService,
    private readonly passwordPolicy: PasswordPolicyService,
    private readonly emailCodes: EmailCodeService,
    private readonly mail: MailService,
    private readonly security: SecurityLogService,
    private readonly jwt: JwtService,
    private readonly twoFactor: OrgTwoFactorService,
    private readonly flags: FeatureFlagsService,
  ) {}

  /**
   * Sign-up step 1: email a code. As for patients (D-32), an address that is
   * already in use gets an email saying so, and the response is the same.
   */
  async startSignup(dto: StartOrgSignupDto): Promise<void> {
    await this.flags.assertOn('org_signup');
    const existing = await this.prisma.orgMember.findUnique({ where: { email: dto.email }, select: { name: true } });
    const code = await this.emailCodes.issue('org_signup', dto.email, { decoy: !!existing });
    if (existing) await this.mail.sendOrgAccountExists(dto.email, existing.name);
    else if (code) await this.mail.sendSignupCode(dto.email, code, EMAIL_CODE_MINUTES);
  }

  /** Sign-up step 2: the right code returns the one-time token that `register` needs. */
  async confirmSignup(dto: ConfirmOrgSignupDto): Promise<OrgSignupTokenResponse> {
    return { signupToken: await this.emailCodes.confirmSignup(dto.email, dto.code, 'org_signup') };
  }

  /** Sign-up step 3: creates the organisation as `pending`, with this person as its first admin, and signs them in. */
  async register(dto: RegisterOrgDto, client: ClientContext): Promise<{ body: OrgAuthResponse; refreshToken: string }> {
    await this.emailCodes.assertSignupToken(dto.email, dto.signupToken, 'org_signup');
    await this.flags.assertOn('org_signup');
    if (await this.passwordPolicy.isBreached(dto.password)) {
      throw AppException.validation({ password: 'This password is too common. Choose another.' });
    }
    const taken = await this.prisma.orgMember.findUnique({ where: { email: dto.email }, select: { id: true } });
    if (taken) throw AppException.conflict('This email already has a Karevo organisation account.');

    const passwordHash = await this.crypto.hashSecret(dto.password);
    const member = await this.prisma.$transaction(async (tx) => {
      await this.emailCodes.spendSignupToken(tx, dto.email, dto.signupToken, 'org_signup');
      const org = await tx.organisation.create({
        data: {
          name: dto.orgName,
          kind: dto.kind,
          cacNumber: dto.cacNumber || null,
          email: dto.email,
          phone: dto.phone,
          authorisedPerson: dto.name,
        },
      });
      const created = await tx.orgMember.create({
        data: { orgId: org.id, name: dto.name, email: dto.email, role: 'admin', status: 'active', passwordHash, activatedAt: new Date() },
        include: { org: true },
      });
      await this.activity.recordOrg(org.id, created.id, 'Organisation Registered', `${dto.name} registered ${dto.orgName}`, 'info', tx);
      return created;
    });

    const { session, refreshToken } = await this.sessions.create(member.id, client);
    await this.security.record({ realm: 'org', event: 'account_created', outcome: 'success', actorId: member.id, orgId: member.orgId, sessionId: session.id, reason: 'org_registered' });
    const tokens = await this.sessions.issueAccessToken(member.id, session.id);
    return { body: { ...tokens, me: { member: toMemberView(member), org: toOrgProfileView(member.org) } }, refreshToken };
  }

  /** Sets the invitee's name and password, activates the account and signs them in. */
  async acceptInvite(dto: AcceptInviteDto, client: ClientContext): Promise<{ body: OrgAuthResponse; refreshToken: string }> {
    if (await this.passwordPolicy.isBreached(dto.password)) {
      throw AppException.validation({ password: 'This password is too common. Choose another.' });
    }
    const invalid = () => AppException.validation({ token: 'This invite link is invalid or has expired.' });

    const invite = await this.prisma.orgInvite.findUnique({
      where: { tokenHash: this.crypto.sha256(dto.token) },
      include: { member: { include: { org: true } } },
    });
    const now = new Date();
    if (!invite || invite.usedAt || invite.expiresAt <= now || invite.member.status !== 'invited') throw invalid();
    if (BLOCKED_ORG_STATUSES.includes(invite.member.org.status)) throw invalid();

    const passwordHash = await this.crypto.hashSecret(dto.password);
    const result = await this.prisma.$transaction(async (tx) => {
      // Conditional update: two concurrent accepts of one link succeed at most once.
      const used = await tx.orgInvite.updateMany({ where: { id: invite.id, usedAt: null }, data: { usedAt: now } });
      if (used.count !== 1) throw invalid();

      const member = await tx.orgMember.update({
        where: { id: invite.memberId },
        data: { name: dto.name, passwordHash, status: 'active', activatedAt: now },
      });
      await this.activity.recordOrg(member.orgId, member.id, 'Member Joined', `${member.name} accepted their invite`, 'info', tx);
      return member;
    });

    const { session, refreshToken } = await this.sessions.create(result.id, client);
    await this.security.record({ realm: 'org', event: 'account_created', outcome: 'success', actorId: result.id, orgId: result.orgId, sessionId: session.id, reason: 'invite_accepted' });
    const tokens = await this.sessions.issueAccessToken(result.id, session.id);
    return {
      body: { ...tokens, me: { member: toMemberView(result), org: toOrgProfileView(invite.member.org) } },
      refreshToken,
    };
  }

  async login(
    dto: OrgLoginDto,
    client: ClientContext,
  ): Promise<{ body: OrgAuthResponse; refreshToken: string } | { body: OrgTwoFactorChallengeResponse; refreshToken?: undefined }> {
    const member = await this.prisma.orgMember.findUnique({ where: { email: dto.email }, include: { org: true } });
    if (!member?.passwordHash) {
      await this.crypto.verifySecret(await this.getDummyHash(), dto.password);
      await this.security.record({
        realm: 'org',
        event: 'sign_in_failed',
        outcome: 'failure',
        actorId: member?.id,
        orgId: member?.orgId,
        email: dto.email,
        reason: member ? 'invite_not_accepted' : 'unknown_account',
      });
      throw AppException.invalidCredentials();
    }

    const ok = await this.crypto.verifySecret(member.passwordHash, dto.password);
    if (!ok || member.status !== 'active' || BLOCKED_ORG_STATUSES.includes(member.org.status)) {
      const reason = !ok ? 'wrong_password' : member.status !== 'active' ? `member_${member.status}` : `org_${member.org.status}`;
      await this.security.record({ realm: 'org', event: 'sign_in_failed', outcome: 'failure', actorId: member.id, orgId: member.orgId, email: dto.email, reason });
      throw AppException.invalidCredentials();
    }

    // Two-factor on: the password was right, now the code (D-39).
    if (member.totpConfirmedAt) {
      const challengeToken = await this.jwt.signAsync({ sub: member.id, typ: 'org_2fa' }, { expiresIn: TWO_FACTOR_CHALLENGE_SECONDS });
      return { body: { mfaRequired: true, challengeToken } };
    }

    const { session, refreshToken } = await this.sessions.create(member.id, client);
    await this.security.record({ realm: 'org', event: 'sign_in', outcome: 'success', actorId: member.id, orgId: member.orgId, sessionId: session.id, reason: 'password' });
    const tokens = await this.sessions.issueAccessToken(member.id, session.id);
    return { body: { ...tokens, me: { member: toMemberView(member), org: toOrgProfileView(member.org) } }, refreshToken };
  }

  /** Sign-in step 2: the code from the authenticator app. */
  async verifyTwoFactor(dto: OrgTwoFactorVerifyDto, client: ClientContext): Promise<{ body: OrgAuthResponse; refreshToken: string }> {
    let payload: { sub?: unknown; typ?: unknown };
    try {
      payload = await this.jwt.verifyAsync(dto.challengeToken);
    } catch {
      throw AppException.unauthenticated('That took too long. Please sign in again.');
    }
    if (payload.typ !== 'org_2fa' || typeof payload.sub !== 'string') throw AppException.unauthenticated('Please sign in again.');

    const member = await this.prisma.orgMember.findUnique({ where: { id: payload.sub }, include: { org: true } });
    if (!member || member.status !== 'active' || BLOCKED_ORG_STATUSES.includes(member.org.status) || !member.totpConfirmedAt || !member.totpSecretEnc) {
      throw AppException.invalidCredentials();
    }
    const used = await this.twoFactor.checkSecondFactor(member, dto.code);
    if (!used) {
      await this.security.record({ realm: 'org', event: 'mfa_failed', outcome: 'failure', actorId: member.id, orgId: member.orgId, reason: 'wrong_or_reused_code' });
      throw AppException.validation({ code: "That code isn't right. Try the newest one in your app, or a backup code you haven't used." });
    }

    const { session, refreshToken } = await this.sessions.create(member.id, client);
    await this.security.record({ realm: 'org', event: 'sign_in', outcome: 'success', actorId: member.id, orgId: member.orgId, sessionId: session.id, reason: used === 'app' ? 'password_and_mfa' : 'password_and_backup_code' });
    const tokens = await this.sessions.issueAccessToken(member.id, session.id);
    const body: OrgAuthResponse = { ...tokens, me: { member: toMemberView(member), org: toOrgProfileView(member.org) } };
    if (used === 'backup_code') {
      // A backup code is a sign the phone is lost, or that someone else has one: tell them.
      body.backupCodesLeft = await this.twoFactor.backupCodesLeft(member.id);
      await this.security.record({ realm: 'org', event: 'backup_code_used', outcome: 'success', actorId: member.id, orgId: member.orgId, sessionId: session.id, metadata: { left: body.backupCodesLeft } });
      await this.activity.recordOrg(member.orgId, member.id, 'Backup Code Used', `${member.name} signed in with a backup code`, 'info');
      const left = body.backupCodesLeft;
      this.mail.sendInBackground('backup code notice', () => this.mail.sendOrgBackupCodeUsed(member.email, member.name, left));
    }
    return { body, refreshToken };
  }

  async refresh(refreshToken: string): Promise<{ body: OrgAuthResponse; refreshToken: string }> {
    const { session, refreshToken: next } = await this.sessions.store.rotate(refreshToken);
    // A member removed, or an organisation suspended, since the last refresh cannot continue.
    await this.sessions.validateForRequest(session.id, session.memberId);
    const tokens = await this.sessions.issueAccessToken(session.memberId, session.id);
    // The dashboard restores who is signed in from this after a page reload.
    const member = await this.prisma.orgMember.findUniqueOrThrow({ where: { id: session.memberId }, include: { org: true } });
    return { body: { ...tokens, me: { member: toMemberView(member), org: toOrgProfileView(member.org) } }, refreshToken: next };
  }

  async logout(refreshToken: string | undefined) {
    if (!refreshToken) return;
    const session = await this.sessions.store.revokeByToken(refreshToken);
    if (session) await this.security.record({ realm: 'org', event: 'sign_out', outcome: 'success', actorId: session.memberId, sessionId: session.id });
  }

  /**
   * Emails a reset link to an active member (D-37). Returns before any of that
   * happens and never says whether the address has an account.
   */
  async forgotPassword(dto: ForgotOrgPasswordDto): Promise<void> {
    const member = await this.prisma.orgMember.findUnique({
      where: { email: dto.email },
      include: { org: { select: { status: true } } },
    });
    const blocked = !member ? 'unknown_account' : member.status !== 'active' ? `member_${member.status}` : BLOCKED_ORG_STATUSES.includes(member.org.status) ? `org_${member.org.status}` : null;
    await this.security.record({ realm: 'org', event: 'password_reset_requested', outcome: 'success', actorId: member?.id, orgId: member?.orgId, email: dto.email, reason: blocked });
    if (!member || blocked) return;
    this.mail.sendInBackground('organisation password reset', () => this.emailResetLink(member));
  }

  private async emailResetLink(member: OrgMember): Promise<void> {
    const token = this.crypto.randomToken();
    const issued = await this.prisma.$transaction(async (tx) => {
      // One request at a time per account, so parallel requests can't slip past the limits.
      await tx.$queryRaw`SELECT id FROM "OrgMember" WHERE id = ${member.id}::uuid FOR UPDATE`;
      const now = new Date();
      const recent = await tx.orgPasswordResetToken.findMany({
        where: { memberId: member.id, createdAt: { gt: new Date(now.getTime() - 60 * 60_000) } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const tooSoon = recent[0] && now.getTime() - recent[0].createdAt.getTime() < RESET_EMAIL_GAP_MS;
      if (tooSoon || recent.length >= RESET_EMAILS_PER_HOUR) return false;

      // Only the newest link works: requesting another one cancels the earlier ones.
      await tx.orgPasswordResetToken.updateMany({ where: { memberId: member.id, usedAt: null }, data: { usedAt: now } });
      await tx.orgPasswordResetToken.create({
        data: {
          memberId: member.id,
          tokenHash: this.crypto.sha256(token),
          expiresAt: new Date(now.getTime() + RESET_LINK_MINUTES * 60_000),
        },
      });
      return true;
    });
    if (issued) await this.mail.sendOrgPasswordReset(member.email, member.name, token, RESET_LINK_MINUTES);
  }

  /** Spends a reset link: sets the new password and signs the member out everywhere. */
  async resetPassword(dto: ResetOrgPasswordDto): Promise<void> {
    const invalidLink = () => AppException.validation({ token: 'Invalid or expired password reset link' });
    const reset = await this.prisma.orgPasswordResetToken.findUnique({
      where: { tokenHash: this.crypto.sha256(dto.token) },
      include: { member: { include: { org: { select: { status: true } } } } },
    });
    const now = new Date();
    const failed = (reason: string) =>
      this.security.record({ realm: 'org', event: 'password_reset_failed', outcome: 'failure', actorId: reset?.memberId, orgId: reset?.member.orgId, reason });
    if (!reset || reset.usedAt || reset.expiresAt <= now) {
      await failed(!reset ? 'unknown_link' : 'used_or_expired_link');
      throw invalidLink();
    }
    const { member } = reset;
    if (member.status !== 'active' || BLOCKED_ORG_STATUSES.includes(member.org.status)) {
      await failed('account_not_active');
      throw invalidLink();
    }

    if (await this.passwordPolicy.isBreached(dto.newPassword)) {
      throw AppException.validation({ newPassword: 'This password is too common. Choose another.' });
    }
    const passwordHash = await this.crypto.hashSecret(dto.newPassword);

    await this.prisma.$transaction(async (tx) => {
      // Claim the link first; a concurrent reset with the same one gets count 0.
      const claimed = await tx.orgPasswordResetToken.updateMany({
        where: { id: reset.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (claimed.count === 0) throw invalidLink();
      // Someone removed from the team in the meantime stays out.
      const updated = await tx.orgMember.updateMany({ where: { id: member.id, status: 'active' }, data: { passwordHash } });
      if (updated.count === 0) throw invalidLink();

      await tx.orgSession.updateMany({ where: { memberId: member.id, revokedAt: null }, data: { revokedAt: now } });
      await this.activity.recordOrg(member.orgId, member.id, 'Password Reset', `${member.name} reset their password`, 'info', tx);
      await this.security.record({ realm: 'org', event: 'password_reset_completed', outcome: 'success', actorId: member.id, orgId: member.orgId }, tx);
    });

    this.mail.sendInBackground('organisation password changed', () => this.mail.sendOrgPasswordChanged(member.email, member.name));
  }

  private getDummyHash() {
    this.dummyHash ??= this.crypto.hashSecret(this.crypto.randomToken());
    return this.dummyHash;
  }
}
