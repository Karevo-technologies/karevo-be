import { Module } from '@nestjs/common';
import { FeedController } from './feed.controller';
import { FeedService } from './feed.service';
import { HealthNewsService, NEWS_SOURCES } from './health-news.service';

/**
 * The patient app's Feed: posts from the Karevo team (written on the super
 * admin Support page, admin-support.service.ts) and health news read from a
 * fixed list of trusted sources (health-news.service.ts).
 */
@Module({
  controllers: [FeedController],
  providers: [FeedService, { provide: HealthNewsService, useFactory: () => new HealthNewsService(NEWS_SOURCES) }],
})
export class FeedModule {}
