import { HttpStatus, Injectable } from '@nestjs/common';
import { OrgMember, Prisma } from '@prisma/client';
import { randomInt } from 'crypto';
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

type Tx = Prisma.TransactionClient;

/** How many backup codes each staff member gets (D-43). */
export const BACKUP_CODE_COUNT = 10;
/** No 0, 1, I or O, so codes read back without mistakes. 32 letters: 50 bits a code. */
const BACKUP_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const BACKUP_LENGTH = 10;
const TOTP_FORMAT = /^\d{6}$/;

/** Upper case, without spaces or dashes; null if it can't be a backup code. */
export function normaliseBackupCode(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]/g, '');
  return code.length === BACKUP_LENGTH && [...code].every((c) => BACKUP_ALPHABET.includes(c)) ? code : null;
}

function newBackupCode(): string {
  const code = Array.from({ length: BACKUP_LENGTH }, () => BACKUP_ALPHABET[randomInt(BACKUP_ALPHABET.length)]).join('');
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

export type SecondFactor = 'app' | 'backup_code';

/**
 * Two-factor sign-in for organisation staff (docs/DECISIONS.md, D-39, D-42):
 * an authenticator app code after the password, with one-time backup codes
 * for a lost phone (D-43).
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

  /** Step 2: the first code from the app turns it on, and gives the backup codes, shown this once. */
  async confirm(me: RequestOrgMember, code: string): Promise<{ enabled: true; backupCodes: string[] }> {
    const member = await this.prisma.orgMember.findUniqueOrThrow({ where: { id: me.id } });
    if (member.totpConfirmedAt) throw AppException.conflict('Two-factor sign-in is already on.');
    if (!member.totpSecretEnc) throw AppException.validation({ code: 'Start again: scan a new code first.' });
    if (!TOTP_FORMAT.test(code) || !(await this.consume(member.id, this.crypto.decrypt(member.totpSecretEnc), code, member.twoFactorLastStep))) {
      throw AppException.validation({ code: "That code isn't right. Check the time on your phone and try the newest code." });
    }

    const backupCodes = await this.prisma.$transaction(async (tx) => {
      await tx.orgMember.update({ where: { id: me.id }, data: { totpConfirmedAt: new Date() } });
      const codes = await this.replaceBackupCodes(tx, me.id);
      await this.activity.recordOrg(me.orgId, me.id, 'Two-Factor On', `${member.name} turned on two-factor sign-in`, 'info', tx);
      await this.security.record({ realm: 'org', event: 'mfa_enabled', outcome: 'success', actorId: me.id, orgId: me.orgId }, tx);
      return codes;
    });
    return { enabled: true, backupCodes };
  }

  /**
   * Turning it off takes the password and a current code (or a backup code),
   * so a borrowed session can't. It's how staff move to a new phone: until
   * they set it up again, the API lets them do nothing else (D-42).
   */
  async disable(me: RequestOrgMember, dto: OrgTwoFactorDisableDto): Promise<{ enabled: false }> {
    const member = await this.prisma.orgMember.findUniqueOrThrow({ where: { id: me.id } });
    if (!member.totpConfirmedAt || !member.totpSecretEnc) return { enabled: false };
    await this.checkPassword(me, member.passwordHash, dto.password, 'disable_2fa');
    if (!(await this.checkSecondFactor(member, dto.code))) {
      await this.security.record({ realm: 'org', event: 'reauth_failed', outcome: 'failure', actorId: me.id, orgId: me.orgId, reason: 'disable_2fa_code' });
      throw AppException.validation({ code: "That code isn't right." });
    }

    await this.prisma.$transaction(async (tx) => {
      await this.clear(tx, me.id);
      await this.activity.recordOrg(me.orgId, me.id, 'Two-Factor Off', `${member.name} turned off two-factor sign-in`, 'info', tx);
      await this.security.record({ realm: 'org', event: 'mfa_disabled', outcome: 'success', actorId: me.id, orgId: me.orgId }, tx);
    });
    return { enabled: false };
  }

  /** How many unused backup codes the signed-in member has. */
  async status(me: RequestOrgMember): Promise<{ backupCodesLeft: number }> {
    return { backupCodesLeft: await this.backupCodesLeft(me.id) };
  }

  /** New backup codes, replacing every old one. Takes the password and a current code. */
  async newBackupCodes(me: RequestOrgMember, dto: OrgTwoFactorDisableDto): Promise<{ backupCodes: string[] }> {
    const member = await this.prisma.orgMember.findUniqueOrThrow({ where: { id: me.id } });
    if (!member.totpConfirmedAt || !member.totpSecretEnc) throw AppException.conflict('Turn on two-factor sign-in first.');
    await this.checkPassword(me, member.passwordHash, dto.password, 'backup_codes');
    if (!(await this.checkSecondFactor(member, dto.code))) {
      await this.security.record({ realm: 'org', event: 'reauth_failed', outcome: 'failure', actorId: me.id, orgId: me.orgId, reason: 'backup_codes_code' });
      throw AppException.validation({ code: "That code isn't right." });
    }
    const backupCodes = await this.prisma.$transaction(async (tx) => {
      const codes = await this.replaceBackupCodes(tx, me.id);
      await this.activity.recordOrg(me.orgId, me.id, 'Backup Codes Created', `${member.name} created new backup codes`, 'info', tx);
      await this.security.record({ realm: 'org', event: 'backup_codes_created', outcome: 'success', actorId: me.id, orgId: me.orgId }, tx);
      return codes;
    });
    return { backupCodes };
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
      await this.clear(tx, memberId);
      await tx.orgSession.updateMany({ where: { memberId, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.activity.recordOrg(me.orgId, me.id, 'Two-Factor Reset', `Two-factor sign-in was reset for ${member.name}`, 'info', tx);
      await this.security.record(
        { realm: 'org', event: 'mfa_disabled', outcome: 'success', actorId: memberId, orgId: me.orgId, reason: 'reset_by_org_admin', metadata: { resetBy: me.id } },
        tx,
      );
    });
  }

  /**
   * The second factor at sign-in or for a sensitive change: a 6-digit app code
   * or a backup code. Each works once. Says which was used, or null.
   */
  async checkSecondFactor(member: Pick<OrgMember, 'id' | 'totpSecretEnc' | 'twoFactorLastStep'>, input: string): Promise<SecondFactor | null> {
    const code = input.trim();
    if (TOTP_FORMAT.test(code)) {
      if (!member.totpSecretEnc) return null;
      return (await this.consume(member.id, this.crypto.decrypt(member.totpSecretEnc), code, member.twoFactorLastStep)) ? 'app' : null;
    }
    const backup = normaliseBackupCode(code);
    if (!backup) return null;
    const { count } = await this.prisma.orgBackupCode.updateMany({
      where: { memberId: member.id, codeHash: this.hash(member.id, backup), usedAt: null },
      data: { usedAt: new Date() },
    });
    return count === 1 ? 'backup_code' : null;
  }

  backupCodesLeft(memberId: string): Promise<number> {
    return this.prisma.orgBackupCode.count({ where: { memberId, usedAt: null } });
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

  /** Keyed with the server's index key and the member, so a copied table can't be guessed offline. */
  private hash(memberId: string, code: string): string {
    return this.crypto.blindIndex(`org-backup-code:${memberId}:${code}`);
  }

  private async replaceBackupCodes(tx: Tx, memberId: string): Promise<string[]> {
    const codes = new Set<string>();
    while (codes.size < BACKUP_CODE_COUNT) codes.add(newBackupCode());
    await tx.orgBackupCode.deleteMany({ where: { memberId } });
    await tx.orgBackupCode.createMany({ data: [...codes].map((c) => ({ memberId, codeHash: this.hash(memberId, normaliseBackupCode(c)!) })) });
    return [...codes];
  }

  private async clear(tx: Tx, memberId: string) {
    await tx.orgMember.update({ where: { id: memberId }, data: { totpSecretEnc: null, totpConfirmedAt: null, twoFactorLastStep: null } });
    await tx.orgBackupCode.deleteMany({ where: { memberId } });
  }

  private async checkPassword(me: RequestOrgMember, hash: string | null, password: string, reason: string) {
    if (hash && (await this.crypto.verifySecret(hash, password))) return;
    await this.security.record({ realm: 'org', event: 'reauth_failed', outcome: 'failure', actorId: me.id, orgId: me.orgId, reason });
    throw AppException.validation({ password: 'Incorrect password' });
  }
}
