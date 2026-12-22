import { HttpStatus, Injectable } from '@nestjs/common';
import { ActivityService } from '../../activity/activity.service';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { CryptoService } from '../../crypto/crypto.service';
import { generateTotpSecret, matchTotpStep } from '../../crypto/totp';
import { PrismaService } from '../../prisma/prisma.service';
import { SecurityLogService } from '../../security/security-log.service';
import { OrgTwoFactorDisableDto, OrgTwoFactorSetupDto, OrgTwoFactorSetupResponse } from './dto/org.dto';
import { RequestOrgMember } from './org-context';
import { OrgSessionService } from './org-session.service';

/**
 * Two-factor sign-in for organisation staff (docs/DECISIONS.md, D-39): an
 * authenticator app code after the password, once a member turns it on.
 */
@Injectable()
export class OrgTwoFactorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly activity: ActivityService,
    private readonly sessions: OrgSessionService,
    private readonly security: SecurityLogService,
  ) {}

  /**
   * Step 1: the password, then a secret to scan. Nothing changes at sign-in
   * until the first code is confirmed. Asking again replaces an unconfirmed secret.
   */
  async setup(me: RequestOrgMember, dto: OrgTwoFactorSetupDto): Promise<OrgTwoFactorSetupResponse> {
    const member = await this.prisma.orgMember.findUniqueOrThrow({ where: { id: me.id } });
    if (member.totpConfirmedAt) throw AppException.conflict('Two-factor sign-in is already on.');
    await this.checkPassword(me, member.passwordHash, dto.password, 'setup_2fa');

    const secret = generateTotpSecret();
    await this.prisma.orgMember.update({
      where: { id: me.id },
      data: { totpSecretEnc: this.crypto.encrypt(secret), totpConfirmedAt: null, twoFactorLastStep: null },
    });
    const label = encodeURIComponent(`Karevo:${member.email}`);
    return { setupUri: `otpauth://totp/${label}?secret=${secret}&issuer=Karevo`, secret };
  }

  /** Step 2: the first code from the app turns it on. */
  async confirm(me: RequestOrgMember, code: string): Promise<{ enabled: true }> {
    const member = await this.prisma.orgMember.findUniqueOrThrow({ where: { id: me.id } });
    if (member.totpConfirmedAt) throw AppException.conflict('Two-factor sign-in is already on.');
    if (!member.totpSecretEnc) throw AppException.validation({ code: 'Start again: scan a new code first.' });
    if (!(await this.consume(member.id, this.crypto.decrypt(member.totpSecretEnc), code, member.twoFactorLastStep))) {
      throw AppException.validation({ code: "That code isn't right. Check the time on your phone and try the newest code." });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.orgMember.update({ where: { id: me.id }, data: { totpConfirmedAt: new Date() } });
      await this.activity.recordOrg(me.orgId, me.id, 'Two-Factor On', `${member.name} turned on two-factor sign-in`, 'info', tx);
      await this.security.record({ realm: 'org', event: 'mfa_enabled', outcome: 'success', actorId: me.id, orgId: me.orgId }, tx);
    });
    return { enabled: true };
  }

  /**
   * Turning it off takes the password and a current code, so a borrowed
   * session can't. It's how staff move to a new phone: until they set it up
   * again, the API lets them do nothing else (D-42).
   */
  async disable(me: RequestOrgMember, dto: OrgTwoFactorDisableDto): Promise<{ enabled: false }> {
    const member = await this.prisma.orgMember.findUniqueOrThrow({ where: { id: me.id } });
    if (!member.totpConfirmedAt || !member.totpSecretEnc) return { enabled: false };
    await this.checkPassword(me, member.passwordHash, dto.password, 'disable_2fa');
    if (!(await this.consume(member.id, this.crypto.decrypt(member.totpSecretEnc), dto.code, member.twoFactorLastStep))) {
      await this.security.record({ realm: 'org', event: 'reauth_failed', outcome: 'failure', actorId: me.id, orgId: me.orgId, reason: 'disable_2fa_code' });
      throw AppException.validation({ code: "That code isn't right." });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.orgMember.update({ where: { id: me.id }, data: { totpSecretEnc: null, totpConfirmedAt: null, twoFactorLastStep: null } });
      await this.activity.recordOrg(me.orgId, me.id, 'Two-Factor Off', `${member.name} turned off two-factor sign-in`, 'info', tx);
      await this.security.record({ realm: 'org', event: 'mfa_disabled', outcome: 'success', actorId: me.id, orgId: me.orgId }, tx);
    });
    return { enabled: false };
  }

  /**
   * An admin clears a teammate's two-factor (a lost phone). The teammate is
   * signed out everywhere, and sets it up again after their password next time.
   */
  async resetForMember(me: RequestOrgMember, memberId: string): Promise<void> {
    if (memberId === me.id) {
      throw new AppException(HttpStatus.FORBIDDEN, ErrorCode.FORBIDDEN, 'Turn off your own two-factor in Account security.');
    }
    await this.prisma.$transaction(async (tx) => {
      const member = await tx.orgMember.findFirst({ where: { id: memberId, orgId: me.orgId, status: { not: 'removed' } } });
      if (!member) throw AppException.notFound('Member');
      if (!member.totpConfirmedAt && !member.totpSecretEnc) return;
      await tx.orgMember.update({ where: { id: memberId }, data: { totpSecretEnc: null, totpConfirmedAt: null, twoFactorLastStep: null } });
      await tx.orgSession.updateMany({ where: { memberId, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.activity.recordOrg(me.orgId, me.id, 'Two-Factor Reset', `Two-factor sign-in was reset for ${member.name}`, 'info', tx);
      await this.security.record(
        { realm: 'org', event: 'mfa_disabled', outcome: 'success', actorId: memberId, orgId: me.orgId, reason: 'reset_by_org_admin', metadata: { resetBy: me.id } },
        tx,
      );
    });
  }

  /**
   * Checks a code and records its time step, so a code (or an older one) works
   * once, even when two requests carry it at the same moment.
   */
  async consume(memberId: string, secret: string, code: string, lastStep: number | null): Promise<boolean> {
    const step = matchTotpStep(secret, code);
    if (step === null || (lastStep !== null && step <= lastStep)) return false;
    const { count } = await this.prisma.orgMember.updateMany({
      where: { id: memberId, OR: [{ twoFactorLastStep: null }, { twoFactorLastStep: { lt: step } }] },
      data: { twoFactorLastStep: step },
    });
    return count === 1;
  }

  private async checkPassword(me: RequestOrgMember, hash: string | null, password: string, reason: string) {
    if (hash && (await this.crypto.verifySecret(hash, password))) return;
    await this.security.record({ realm: 'org', event: 'reauth_failed', outcome: 'failure', actorId: me.id, orgId: me.orgId, reason });
    throw AppException.validation({ password: 'Incorrect password' });
  }
}
