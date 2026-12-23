import { Injectable } from '@nestjs/common';
import { SupportMessage, SupportTicket } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { CryptoService } from '../../crypto/crypto.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateTicketDto, TicketReplyDto, TicketSummaryView, TicketView } from './dto/support.dto';
import { FeatureFlagsService } from './feature-flags.service';

/** Who is asking: a patient, or an organisation staff member. */
export type Requester = { kind: 'patient'; userId: string } | { kind: 'org'; memberId: string };

/** At most this many unresolved requests per person, so one account can't flood the queue. */
export const MAX_OPEN_TICKETS = 5;

/**
 * Support requests as their senders see them. Subjects, messages and staff
 * notes are encrypted at rest (they can hold health details); requesters only
 * ever see their own requests, and staff replies as "Karevo support".
 */
@Injectable()
export class SupportTicketsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly flags: FeatureFlagsService,
  ) {}

  async list(req: Requester): Promise<TicketSummaryView[]> {
    const tickets = await this.prisma.supportTicket.findMany({
      where: owner(req),
      orderBy: { lastMessageAt: 'desc' },
      take: 100,
    });
    return tickets.map((t) => this.summary(t));
  }

  async create(req: Requester, dto: CreateTicketDto): Promise<TicketView> {
    await this.flags.assertOn('support_requests');
    const unresolved = await this.prisma.supportTicket.count({ where: { ...owner(req), status: { in: ['open', 'waiting'] } } });
    if (unresolved >= MAX_OPEN_TICKETS) {
      throw AppException.conflict(`You have ${unresolved} requests still open. Reply on one of those, or wait for an answer, before opening another.`);
    }
    const ticket = await this.prisma.supportTicket.create({
      data: {
        ...owner(req),
        subjectEnc: this.crypto.encrypt(dto.subject),
        messages: { create: { bodyEnc: this.crypto.encrypt(dto.message) } },
      },
      include: { messages: true },
    });
    return this.view(ticket);
  }

  async get(req: Requester, id: string): Promise<TicketView> {
    return this.view(await this.find(req, id));
  }

  /** The requester writes again: the request goes back to Karevo (open), unless it is closed. */
  async reply(req: Requester, id: string, dto: TicketReplyDto): Promise<TicketView> {
    const ticket = await this.find(req, id);
    if (ticket.status === 'closed') {
      throw AppException.conflict('This request is closed. Open a new request if you still need help.');
    }
    const now = new Date();
    const updated = await this.prisma.supportTicket.update({
      where: { id: ticket.id },
      data: {
        status: 'open',
        lastMessageAt: now,
        messages: { create: { bodyEnc: this.crypto.encrypt(dto.message), createdAt: now } },
      },
      include: { messages: true },
    });
    return this.view(updated);
  }

  private async find(req: Requester, id: string) {
    const ticket = await this.prisma.supportTicket.findFirst({ where: { id, ...owner(req) }, include: { messages: true } });
    // Someone else's request is "not found", so ids can't be probed.
    if (!ticket) throw AppException.notFound('Support request');
    return ticket;
  }

  private summary(t: SupportTicket): TicketSummaryView {
    return {
      id: t.id,
      ref: t.ref,
      subject: this.crypto.decrypt(t.subjectEnc),
      status: t.status,
      lastMessageAt: t.lastMessageAt.toISOString(),
      createdAt: t.createdAt.toISOString(),
    };
  }

  private view(t: SupportTicket & { messages: SupportMessage[] }): TicketView {
    return {
      ...this.summary(t),
      messages: [...t.messages]
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map((m) => ({
          id: m.id,
          from: m.adminId ? 'karevo' : 'you',
          body: this.crypto.decrypt(m.bodyEnc),
          createdAt: m.createdAt.toISOString(),
        })),
    };
  }
}

function owner(req: Requester): { userId: string } | { memberId: string } {
  return req.kind === 'patient' ? { userId: req.userId } : { memberId: req.memberId };
}
