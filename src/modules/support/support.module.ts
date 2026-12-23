import { Global, Module } from '@nestjs/common';
import { BroadcastsService } from './broadcasts.service';
import { FeatureFlagsService } from './feature-flags.service';
import { LegalService } from './legal.service';
import { OrgSupportController, SupportController } from './support.controller';
import { SupportTicketsService } from './support-tickets.service';

/**
 * Support & Config: help requests, announcements, terms versions and feature
 * switches. Global because sign-up checks the switches and records terms, and
 * the admin module manages all four (admin-support.controller.ts).
 */
@Global()
@Module({
  controllers: [SupportController, OrgSupportController],
  providers: [SupportTicketsService, BroadcastsService, LegalService, FeatureFlagsService],
  exports: [SupportTicketsService, BroadcastsService, LegalService, FeatureFlagsService],
})
export class SupportModule {}
