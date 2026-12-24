import { Injectable } from '@nestjs/common';
import { Prisma, SupportTicketStatus } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  AdminAcceptanceQueryDto,
  AdminAcceptanceView,
  AdminBroadcastView,
  AdminFeatureFlagView,
  AdminLegalOverview,
  AdminTicketListQueryDto,
  AdminTicketRequester,
  AdminTicketSummaryView,
  AdminTicketUpdateDto,
  AdminTicketView,
  CreateBroadcastDto,
  PublishLegalDto,
  TicketReplyDto,
} from '../support/dto/support.dto';
import { AdminFeedPostView, CreateFeedPostDto, UpdateFeedPostDto } from '../feed/dto/feed.dto';
import { FEATURE_FLAGS, FeatureFlagKey, FeatureFlagsService } from '../support/feature-flags.service';
import { RequestAdmin } from './admin-context';
import { AdminAuditService } from './admin-audit.service';
import { maskEmail } from './admin-users.service';

const TICKET_REASON = 'support_request';
const CONFIG_REASON = 'platform_config';
const DAY = 24 * 60 * 60 * 1000;

const requesterInclude = {
  user: { select: { name: true, email: true, karevoId: true } },
  member: { select: { name: true, email: true, role: true, org: { select: { name: true, status: true } } } },
} satisfies Prisma.SupportTicketInclude;

type TicketWithRequester = Prisma.SupportTicketGetPayload<{ include: typeof requesterInclude }>;

/**
 * The super admin Support page: answering help requests, announcements, terms
 * versions and feature switches. Every change is written to the admin audit
 * log in the same transaction.
 */
@Injectable()
export class AdminSupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly audit: AdminAuditService,
    private readonly mail: MailService,
    private readonly flags: FeatureFlagsService,
  ) {}

  // ---------- help requests ----------

  async listTickets(query: AdminTicketListQueryDto): Promise<AdminTicketSummaryView[]> {
    const status = query.status ?? 'active';
    const where: Prisma.SupportTicketWhereInput =
      status === 'all' ? {} : status === 'active' ? { status: { in: ['open', 'waiting'] } } : { status };
    const tickets = await this.prisma.supportTicket.findMany({
      where,
      include: requesterInclude,
      // Oldest unanswered first for the active queue; newest first otherwise.
      orderBy: { lastMessageAt: status === 'active' || status === 'open' ? 'asc' : 'desc' },
      take: 200,
    });
    return tickets.map((t) => this.summary(t));
  }

  async getTicket(id: string): Promise<AdminTicketView> {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id },
      include: { ...requesterInclude, messages: { orderBy: { createdAt: 'asc' }, include: { admin: { select: { name: true } } } } },
    });
    if (!ticket) throw AppException.notFound('Support request');
    return {
      ...this.summary(ticket),
      note: ticket.noteEnc ? this.crypto.decrypt(ticket.noteEnc) : null,
      messages: ticket.messages.map((m) => ({
        id: m.id,
        from: m.adminId ? 'staff' : 'requester',
        staffName: m.admin?.name ?? null,
        body: this.crypto.decrypt(m.bodyEnc),
        createdAt: m.createdAt.toISOString(),
      })),
    };
  }

  /**
   * Staff reply: the request waits for the requester. They get an email saying
   * there is a reply, without the reply itself (it may hold health details).
   */
  async reply(me: RequestAdmin, id: string, dto: TicketReplyDto): Promise<AdminTicketView> {
    const ticket = await this.prisma.supportTicket.findUnique({ where: { id }, include: requesterInclude });
    if (!ticket) throw AppException.notFound('Support request');
    if (ticket.status === 'closed') throw AppException.conflict('This request is closed. Reopen it before replying.');
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.supportTicket.update({
        where: { id },
        data: {
          status: 'waiting',
          lastMessageAt: now,
          messages: { create: { adminId: me.id, bodyEnc: this.crypto.encrypt(dto.message), createdAt: now } },
        },
      });
      await this.audit.log(me.id, { action: 'support.reply', targetType: 'support_ticket', targetId: id, reasonCode: TICKET_REASON }, tx);
    });
    const to = ticket.user ?? ticket.member;
    if (to) {
      const app = ticket.user ? 'patient' : 'org';
      this.mail.sendInBackground('support reply', () => this.mail.sendSupportReply(to.email, to.name, ticket.ref, app));
    }
    return this.getTicket(id);
  }

  async updateTicket(me: RequestAdmin, id: string, dto: AdminTicketUpdateDto): Promise<AdminTicketView> {
    const ticket = await this.prisma.supportTicket.findUnique({ where: { id } });
    if (!ticket) throw AppException.notFound('Support request');
    const data: Prisma.SupportTicketUpdateInput = {};
    const changed: string[] = [];
    if (dto.status && dto.status !== ticket.status) {
      data.status = dto.status;
      changed.push('status');
    }
    if (dto.note !== undefined) {
      data.noteEnc = dto.note ? this.crypto.encrypt(dto.note) : null;
      changed.push('note');
    }
    if (changed.length) {
      await this.prisma.$transaction(async (tx) => {
        await tx.supportTicket.update({ where: { id }, data });
        await this.audit.log(
          me.id,
          {
            action: 'support.update',
            targetType: 'support_ticket',
            targetId: id,
            reasonCode: TICKET_REASON,
            // The note's text stays out of the audit log: it is encrypted on the ticket.
            metadata: { changed, ...(data.status ? { from: ticket.status, to: dto.status as SupportTicketStatus } : {}) },
          },
          tx,
        );
      });
    }
    return this.getTicket(id);
  }

  // ---------- announcements ----------

  async listBroadcasts(): Promise<AdminBroadcastView[]> {
    const rows = await this.prisma.broadcast.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { createdBy: { select: { name: true } } },
    });
    const now = Date.now();
    return rows.map((b) => ({
      id: b.id,
      title: b.title,
      body: b.body,
      audience: b.audience,
      createdAt: b.createdAt.toISOString(),
      expiresAt: b.expiresAt.toISOString(),
      endedAt: b.endedAt?.toISOString() ?? null,
      createdByName: b.createdBy.name,
      active: !b.endedAt && b.expiresAt.getTime() > now,
    }));
  }

  async createBroadcast(me: RequestAdmin, dto: CreateBroadcastDto): Promise<AdminBroadcastView[]> {
    await this.prisma.$transaction(async (tx) => {
      const b = await tx.broadcast.create({
        data: { title: dto.title, body: dto.body, audience: dto.audience, createdById: me.id, expiresAt: new Date(Date.now() + dto.days * DAY) },
      });
      await this.audit.log(
        me.id,
        { action: 'broadcast.create', targetType: 'broadcast', targetId: b.id, reasonCode: CONFIG_REASON, metadata: { audience: dto.audience, days: dto.days } },
        tx,
      );
    });
    return this.listBroadcasts();
  }

  async endBroadcast(me: RequestAdmin, id: string): Promise<AdminBroadcastView[]> {
    const b = await this.prisma.broadcast.findUnique({ where: { id } });
    if (!b) throw AppException.notFound('Announcement');
    if (!b.endedAt) {
      await this.prisma.$transaction(async (tx) => {
        await tx.broadcast.update({ where: { id }, data: { endedAt: new Date() } });
        await this.audit.log(me.id, { action: 'broadcast.end', targetType: 'broadcast', targetId: id, reasonCode: CONFIG_REASON }, tx);
      });
    }
    return this.listBroadcasts();
  }

  // ---------- Feed posts ----------

  async listFeedPosts(): Promise<AdminFeedPostView[]> {
    const rows = await this.prisma.feedPost.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { createdBy: { select: { name: true } } },
    });
    return rows.map((p) => ({
      id: p.id,
      title: p.title,
      body: p.body,
      linkUrl: p.linkUrl,
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
      publishedAt: p.publishedAt?.toISOString() ?? null,
      createdByName: p.createdBy.name,
    }));
  }

  async createFeedPost(me: RequestAdmin, dto: CreateFeedPostDto): Promise<AdminFeedPostView[]> {
    await this.prisma.$transaction(async (tx) => {
      const p = await tx.feedPost.create({
        data: { title: dto.title, body: dto.body, linkUrl: dto.linkUrl ?? null, createdById: me.id, publishedAt: dto.publish ? new Date() : null },
      });
      await this.audit.log(
        me.id,
        { action: 'feed_post.create', targetType: 'feed_post', targetId: p.id, reasonCode: CONFIG_REASON, metadata: { published: dto.publish } },
        tx,
      );
    });
    return this.listFeedPosts();
  }

  async updateFeedPost(me: RequestAdmin, id: string, dto: UpdateFeedPostDto): Promise<AdminFeedPostView[]> {
    await this.findFeedPost(id);
    await this.prisma.$transaction(async (tx) => {
      await tx.feedPost.update({ where: { id }, data: { title: dto.title, body: dto.body, linkUrl: dto.linkUrl ?? null } });
      await this.audit.log(me.id, { action: 'feed_post.update', targetType: 'feed_post', targetId: id, reasonCode: CONFIG_REASON }, tx);
    });
    return this.listFeedPosts();
  }

  /** Publishing puts the post at the top of the Feed; unpublishing takes it out of the app but keeps it here. */
  async setFeedPostPublished(me: RequestAdmin, id: string, published: boolean): Promise<AdminFeedPostView[]> {
    const post = await this.findFeedPost(id);
    if (Boolean(post.publishedAt) !== published) {
      await this.prisma.$transaction(async (tx) => {
        await tx.feedPost.update({ where: { id }, data: { publishedAt: published ? new Date() : null } });
        await this.audit.log(
          me.id,
          { action: published ? 'feed_post.publish' : 'feed_post.unpublish', targetType: 'feed_post', targetId: id, reasonCode: CONFIG_REASON },
          tx,
        );
      });
    }
    return this.listFeedPosts();
  }

  async deleteFeedPost(me: RequestAdmin, id: string): Promise<AdminFeedPostView[]> {
    const post = await this.findFeedPost(id);
    await this.prisma.$transaction(async (tx) => {
      await tx.feedPost.delete({ where: { id } });
      // The title stays in the audit log, so it's clear later what was removed.
      await this.audit.log(
        me.id,
        { action: 'feed_post.delete', targetType: 'feed_post', targetId: id, reasonCode: CONFIG_REASON, metadata: { title: post.title } },
        tx,
      );
    });
    return this.listFeedPosts();
  }

  private async findFeedPost(id: string) {
    const post = await this.prisma.feedPost.findUnique({ where: { id } });
    if (!post) throw AppException.notFound('Post');
    return post;
  }

  // ---------- terms and privacy versions ----------

  async legalOverview(): Promise<AdminLegalOverview> {
    const [rows, patients, orgs] = await Promise.all([
      this.prisma.legalVersion.findMany({
        orderBy: { publishedAt: 'desc' },
        include: { publishedBy: { select: { name: true } }, _count: { select: { acceptances: true } } },
      }),
      this.prisma.user.count({ where: { deactivatedAt: null } }),
      this.prisma.orgMember.count({ where: { status: 'active' } }),
    ]);
    const seen = new Set<string>();
    return {
      versions: rows.map((v) => {
        const key = `${v.document}:${v.audience}`;
        const current = !seen.has(key);
        seen.add(key);
        return {
          id: v.id,
          document: v.document,
          audience: v.audience,
          version: v.version,
          summary: v.summary,
          body: v.body,
          publishedAt: v.publishedAt.toISOString(),
          publishedByName: v.publishedBy.name,
          current,
          acceptedCount: v._count.acceptances,
        };
      }),
      totals: { patients, orgs },
    };
  }

  /** Publishing makes it current at once: everyone in the audience is asked to accept it on their next visit. */
  async publishLegal(me: RequestAdmin, dto: PublishLegalDto): Promise<AdminLegalOverview> {
    const exists = await this.prisma.legalVersion.findUnique({
      where: { document_audience_version: { document: dto.document, audience: dto.audience, version: dto.version } },
    });
    if (exists) throw AppException.validation({ version: `Version ${dto.version} was already published. Use a new version number.` });
    await this.prisma.$transaction(async (tx) => {
      const v = await tx.legalVersion.create({ data: { ...dto, publishedById: me.id } });
      await this.audit.log(
        me.id,
        {
          action: 'legal.publish',
          targetType: 'legal_version',
          targetId: v.id,
          reasonCode: CONFIG_REASON,
          metadata: { document: dto.document, audience: dto.audience, version: dto.version },
        },
        tx,
      );
    });
    return this.legalOverview();
  }

  async listAcceptances(query: AdminAcceptanceQueryDto): Promise<AdminAcceptanceView[]> {
    const rows = await this.prisma.legalAcceptance.findMany({
      where: { version: { ...(query.document && { document: query.document }), ...(query.audience && { audience: query.audience }) } },
      orderBy: { acceptedAt: 'desc' },
      take: 100,
      include: {
        version: { select: { document: true, audience: true, version: true } },
        user: { select: { name: true } },
        member: { select: { name: true, org: { select: { name: true } } } },
      },
    });
    return rows.map((a) => ({
      id: a.id,
      document: a.version.document,
      audience: a.version.audience,
      version: a.version.version,
      accountName: a.user?.name ?? a.member?.name ?? 'Deleted account',
      orgName: a.member?.org.name ?? null,
      acceptedAt: a.acceptedAt.toISOString(),
    }));
  }

  // ---------- feature switches ----------

  async listFlags(): Promise<AdminFeatureFlagView[]> {
    return (await this.flags.list()).map((f) => ({
      key: f.key,
      label: FEATURE_FLAGS[f.key].label,
      description: FEATURE_FLAGS[f.key].description,
      enabled: f.enabled,
      updatedAt: f.updatedAt?.toISOString() ?? null,
      updatedByName: f.updatedByName,
    }));
  }

  async setFlag(me: RequestAdmin, key: string, enabled: boolean): Promise<AdminFeatureFlagView[]> {
    if (!(key in FEATURE_FLAGS)) throw AppException.notFound('Feature switch');
    const flag = key as FeatureFlagKey;
    await this.prisma.$transaction(async (tx) => {
      await this.flags.set(flag, enabled, me.id, tx);
      await this.audit.log(me.id, { action: enabled ? 'flag.on' : 'flag.off', targetType: 'feature_flag', targetId: flag, reasonCode: CONFIG_REASON }, tx);
    });
    return this.listFlags();
  }

  private summary(t: TicketWithRequester): AdminTicketSummaryView {
    return {
      id: t.id,
      ref: t.ref,
      subject: this.crypto.decrypt(t.subjectEnc),
      status: t.status,
      lastMessageAt: t.lastMessageAt.toISOString(),
      createdAt: t.createdAt.toISOString(),
      requester: requesterOf(t),
    };
  }
}

function requesterOf(t: TicketWithRequester): AdminTicketRequester {
  if (t.user) {
    return { kind: 'patient', name: t.user.name, email: maskEmail(t.user.email), karevoId: t.user.karevoId, orgName: null, orgStatus: null, orgRole: null };
  }
  const m = t.member;
  return {
    kind: 'org',
    name: m?.name ?? 'Removed staff member',
    email: m?.email ?? '',
    karevoId: null,
    orgName: m?.org.name ?? null,
    orgStatus: m?.org.status ?? null,
    orgRole: m?.role ?? null,
  };
}
