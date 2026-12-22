import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { Env } from '../../config/env';
import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ORG_SESSION } from './org-context';

type Db = PrismaService | Prisma.TransactionClient;

/** Issues staff invite links. Used by organisation admins and by Karevo admins. */
@Injectable()
export class OrgInvitesService {
  private readonly dashboardUrl: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly mail: MailService,
    config: ConfigService<Env, true>,
  ) {
    this.dashboardUrl = config.get('ORG_DASHBOARD_URL', { infer: true }).replace(/\/+$/, '');
  }

  /**
   * Creates a fresh invite for an `invited` member and emails the link. Only
   * the newest link works: issuing one cancels the member's earlier unused
   * links. Only the token's SHA-256 is stored.
   *
   * The link is a credential (it sets the account's password), so it goes
   * only to the invitee's inbox and is never returned to the person sending
   * the invite (D-26). If the email can't be sent this throws, and the
   * caller's transaction undoes the invite.
   */
  async issue(member: { id: string; name: string; email: string }, orgName: string, db: Db = this.prisma): Promise<{ expiresAt: Date }> {
    const token = this.crypto.randomToken();
    const now = new Date();
    await db.orgInvite.updateMany({ where: { memberId: member.id, usedAt: null }, data: { usedAt: now } });
    const expiresAt = new Date(now.getTime() + ORG_SESSION.inviteTtlMs);
    await db.orgInvite.create({ data: { memberId: member.id, tokenHash: this.crypto.sha256(token), expiresAt } });
    const inviteUrl = `${this.dashboardUrl}/auth/accept-invite?token=${encodeURIComponent(token)}`;
    await this.mail.sendOrgInvite({ to: member.email, name: member.name, orgName, inviteUrl });
    return { expiresAt };
  }
}
