import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { UseRealm } from '../../common/auth/realm';
import {
  AdminAcceptanceQueryDto,
  AdminAcceptanceView,
  AdminBroadcastView,
  AdminFeatureFlagView,
  AdminLegalOverview,
  AdminTicketListQueryDto,
  AdminTicketSummaryView,
  AdminTicketUpdateDto,
  AdminTicketView,
  CreateBroadcastDto,
  PublishLegalDto,
  SetFeatureFlagDto,
  TicketReplyDto,
} from '../support/dto/support.dto';
import { AdminRoles, CurrentAdmin, RequestAdmin } from './admin-context';
import { AdminFeedPostView, CreateFeedPostDto, UpdateFeedPostDto } from '../feed/dto/feed.dto';
import { AdminSupportService } from './admin-support.service';

/**
 * The Support page (karevo-admin /support). Super admins and Ops / Support
 * answer requests and can see everything; only super admins send
 * announcements, write Feed posts, publish terms and flip switches, since
 * those reach everyone.
 */
@ApiTags('Admin · Support & Config')
@ApiBearerAuth()
@UseRealm('admin')
@Controller('admin')
export class AdminSupportController {
  constructor(private readonly support: AdminSupportService) {}

  @Get('support/tickets')
  @AdminRoles('super_admin', 'ops_support')
  listTickets(@Query() query: AdminTicketListQueryDto): Promise<AdminTicketSummaryView[]> {
    return this.support.listTickets(query);
  }

  @Get('support/tickets/:id')
  @AdminRoles('super_admin', 'ops_support')
  getTicket(@Param('id', ParseUUIDPipe) id: string): Promise<AdminTicketView> {
    return this.support.getTicket(id);
  }

  @Post('support/tickets/:id/messages')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin', 'ops_support')
  reply(@CurrentAdmin() me: RequestAdmin, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TicketReplyDto): Promise<AdminTicketView> {
    return this.support.reply(me, id, dto);
  }

  @Patch('support/tickets/:id')
  @AdminRoles('super_admin', 'ops_support')
  updateTicket(@CurrentAdmin() me: RequestAdmin, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AdminTicketUpdateDto): Promise<AdminTicketView> {
    return this.support.updateTicket(me, id, dto);
  }

  @Get('broadcasts')
  @AdminRoles('super_admin', 'ops_support')
  listBroadcasts(): Promise<AdminBroadcastView[]> {
    return this.support.listBroadcasts();
  }

  @Post('broadcasts')
  @AdminRoles('super_admin')
  createBroadcast(@CurrentAdmin() me: RequestAdmin, @Body() dto: CreateBroadcastDto): Promise<AdminBroadcastView[]> {
    return this.support.createBroadcast(me, dto);
  }

  @Post('broadcasts/:id/end')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin')
  endBroadcast(@CurrentAdmin() me: RequestAdmin, @Param('id', ParseUUIDPipe) id: string): Promise<AdminBroadcastView[]> {
    return this.support.endBroadcast(me, id);
  }

  @Get('feed-posts')
  @AdminRoles('super_admin', 'ops_support')
  listFeedPosts(): Promise<AdminFeedPostView[]> {
    return this.support.listFeedPosts();
  }

  @Post('feed-posts')
  @AdminRoles('super_admin')
  createFeedPost(@CurrentAdmin() me: RequestAdmin, @Body() dto: CreateFeedPostDto): Promise<AdminFeedPostView[]> {
    return this.support.createFeedPost(me, dto);
  }

  @Put('feed-posts/:id')
  @AdminRoles('super_admin')
  updateFeedPost(
    @CurrentAdmin() me: RequestAdmin,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateFeedPostDto,
  ): Promise<AdminFeedPostView[]> {
    return this.support.updateFeedPost(me, id, dto);
  }

  @Post('feed-posts/:id/publish')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin')
  publishFeedPost(@CurrentAdmin() me: RequestAdmin, @Param('id', ParseUUIDPipe) id: string): Promise<AdminFeedPostView[]> {
    return this.support.setFeedPostPublished(me, id, true);
  }

  @Post('feed-posts/:id/unpublish')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin')
  unpublishFeedPost(@CurrentAdmin() me: RequestAdmin, @Param('id', ParseUUIDPipe) id: string): Promise<AdminFeedPostView[]> {
    return this.support.setFeedPostPublished(me, id, false);
  }

  @Delete('feed-posts/:id')
  @AdminRoles('super_admin')
  deleteFeedPost(@CurrentAdmin() me: RequestAdmin, @Param('id', ParseUUIDPipe) id: string): Promise<AdminFeedPostView[]> {
    return this.support.deleteFeedPost(me, id);
  }

  @Get('legal')
  @AdminRoles('super_admin', 'ops_support')
  legalOverview(): Promise<AdminLegalOverview> {
    return this.support.legalOverview();
  }

  @Post('legal')
  @AdminRoles('super_admin')
  publishLegal(@CurrentAdmin() me: RequestAdmin, @Body() dto: PublishLegalDto): Promise<AdminLegalOverview> {
    return this.support.publishLegal(me, dto);
  }

  @Get('legal/acceptances')
  @AdminRoles('super_admin', 'ops_support')
  listAcceptances(@Query() query: AdminAcceptanceQueryDto): Promise<AdminAcceptanceView[]> {
    return this.support.listAcceptances(query);
  }

  @Get('flags')
  @AdminRoles('super_admin', 'ops_support')
  listFlags(): Promise<AdminFeatureFlagView[]> {
    return this.support.listFlags();
  }

  @Put('flags/:key')
  @AdminRoles('super_admin')
  setFlag(@CurrentAdmin() me: RequestAdmin, @Param('key') key: string, @Body() dto: SetFeatureFlagDto): Promise<AdminFeatureFlagView[]> {
    return this.support.setFlag(me, key, dto.enabled);
  }
}
