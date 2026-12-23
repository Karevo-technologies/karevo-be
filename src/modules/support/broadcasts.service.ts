import { Injectable } from '@nestjs/common';
import { BroadcastAudience } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ActiveBroadcastView } from './dto/support.dto';

/** At most this many announcements show at once, newest first. */
const MAX_SHOWN = 3;

/** Announcements from Karevo, shown as banners in the patient app and the organisation dashboard. */
@Injectable()
export class BroadcastsService {
  constructor(private readonly prisma: PrismaService) {}

  async active(app: 'patients' | 'orgs'): Promise<ActiveBroadcastView[]> {
    const now = new Date();
    const rows = await this.prisma.broadcast.findMany({
      where: { audience: { in: [app as BroadcastAudience, 'everyone'] }, endedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
      take: MAX_SHOWN,
    });
    return rows.map((b) => ({ id: b.id, title: b.title, body: b.body, createdAt: b.createdAt.toISOString() }));
  }
}
