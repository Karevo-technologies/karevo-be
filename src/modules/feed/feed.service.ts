import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { FeatureFlagsService } from '../support/feature-flags.service';
import { FeedView } from './dto/feed.dto';
import { HealthNewsService } from './health-news.service';

const MAX_POSTS = 30;

@Injectable()
export class FeedService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly news: HealthNewsService,
    private readonly flags: FeatureFlagsService,
  ) {}

  async feed(): Promise<FeedView> {
    const [posts, newsOn] = await Promise.all([
      this.prisma.feedPost.findMany({ where: { publishedAt: { not: null } }, orderBy: { publishedAt: 'desc' }, take: MAX_POSTS }),
      this.flags.isOn('health_news'),
    ]);
    return {
      posts: posts.map((p) => ({ id: p.id, title: p.title, body: p.body, linkUrl: p.linkUrl, publishedAt: p.publishedAt!.toISOString() })),
      news: newsOn ? await this.news.latest() : [],
      newsOn,
    };
  }
}
