import { Injectable } from '@nestjs/common';
import { ActivityService } from '../../activity/activity.service';
import { AppException } from '../../common/errors/app.exception';
import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ClientContext } from '../auth/device';
import { EMAIL_CODE_MINUTES, EmailCodeService } from '../auth/email-codes';
import { PasswordPolicyService } from '../auth/password-policy';
import {
  AcceptInviteDto,
  ConfirmOrgSignupDto,
  OrgAuthResponse,
  OrgLoginDto,
  OrgSignupTokenResponse,
  RegisterOrgDto,
  StartOrgSignupDto,
} from './dto/org.dto';
import { toMemberView, toOrgProfileView } from './org.presenters';
import { OrgSessionService } from './org-session.service';

const BLOCKED_ORG_STATUSES = ['suspended', 'rejected'];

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
  ) {}

  /**
   * Sign-up step 1: email a code. As for patients (D-32), an address that is
   * already in use gets an email saying so, and the response is the same.
   */
  async startSignup(dto: StartOrgSignupDto): Promise<void> {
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
    const tokens = await this.sessions.issueAccessToken(result.id, session.id);
    return {
      body: { ...tokens, me: { member: toMemberView(result), org: toOrgProfileView(invite.member.org) } },
      refreshToken,
    };
  }

  async login(dto: OrgLoginDto, client: ClientContext): Promise<{ body: OrgAuthResponse; refreshToken: string }> {
    const member = await this.prisma.orgMember.findUnique({ where: { email: dto.email }, include: { org: true } });
    if (!member?.passwordHash) {
      await this.crypto.verifySecret(await this.getDummyHash(), dto.password);
      throw AppException.invalidCredentials();
    }

    const ok = await this.crypto.verifySecret(member.passwordHash, dto.password);
    if (!ok || member.status !== 'active' || BLOCKED_ORG_STATUSES.includes(member.org.status)) {
      throw AppException.invalidCredentials();
    }

    const { session, refreshToken } = await this.sessions.create(member.id, client);
    const tokens = await this.sessions.issueAccessToken(member.id, session.id);
    return { body: { ...tokens, me: { member: toMemberView(member), org: toOrgProfileView(member.org) } }, refreshToken };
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
    if (refreshToken) await this.sessions.store.revokeByToken(refreshToken);
  }

  private getDummyHash() {
    this.dummyHash ??= this.crypto.hashSecret(this.crypto.randomToken());
    return this.dummyHash;
  }
}
