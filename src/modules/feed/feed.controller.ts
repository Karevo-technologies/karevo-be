import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { FeedView } from './dto/feed.dto';
import { FeedService } from './feed.service';

@ApiTags('Feed')
@ApiBearerAuth()
@Controller()
export class FeedController {
  constructor(private readonly feed: FeedService) {}

  /** The patient app's Feed: posts from Karevo and the latest health news. */
  @Get('feed')
  get(): Promise<FeedView> {
    return this.feed.feed();
  }
}
