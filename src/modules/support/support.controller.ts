import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/auth/decorators';
import { UseRealm } from '../../common/auth/realm';
import { RequestUser } from '../../common/auth/request-user';
import { LIMITS } from '../../common/throttle/limits';
import { AllowWithoutTwoFactor, CurrentMember, RequestOrgMember } from '../org/org-context';
import { BroadcastsService } from './broadcasts.service';
import {
  AcceptLegalDto,
  ActiveBroadcastView,
  CreateTicketDto,
  LegalVersionView,
  TicketReplyDto,
  TicketSummaryView,
  TicketView,
} from './dto/support.dto';
import { LegalService } from './legal.service';
import { Requester, SupportTicketsService } from './support-tickets.service';

const patient = (me: RequestUser): Requester => ({ kind: 'patient', userId: me.id });
const staff = (me: RequestOrgMember): Requester => ({ kind: 'org', memberId: me.id });

/** Patients: help requests, Karevo announcements and the terms they have accepted. */
@ApiTags('Support')
@ApiBearerAuth()
@Controller()
export class SupportController {
  constructor(
    private readonly tickets: SupportTicketsService,
    private readonly broadcasts: BroadcastsService,
    private readonly legal: LegalService,
  ) {}

  @Get('support/tickets')
  list(@CurrentUser() me: RequestUser): Promise<TicketSummaryView[]> {
    return this.tickets.list(patient(me));
  }

  @Post('support/tickets')
  @Throttle(LIMITS.supportCreate)
  create(@CurrentUser() me: RequestUser, @Body() dto: CreateTicketDto): Promise<TicketView> {
    return this.tickets.create(patient(me), dto);
  }

  @Get('support/tickets/:id')
  get(@CurrentUser() me: RequestUser, @Param('id', ParseUUIDPipe) id: string): Promise<TicketView> {
    return this.tickets.get(patient(me), id);
  }

  @Post('support/tickets/:id/messages')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.supportReply)
  reply(@CurrentUser() me: RequestUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TicketReplyDto): Promise<TicketView> {
    return this.tickets.reply(patient(me), id, dto);
  }

  @Get('broadcasts')
  activeBroadcasts(): Promise<ActiveBroadcastView[]> {
    return this.broadcasts.active('patients');
  }

  @Get('legal')
  legalStatus(@CurrentUser() me: RequestUser): Promise<LegalVersionView[]> {
    return this.legal.status(patient(me));
  }

  @Post('legal/accept')
  @HttpCode(HttpStatus.OK)
  acceptLegal(@CurrentUser() me: RequestUser, @Body() dto: AcceptLegalDto): Promise<LegalVersionView[]> {
    return this.legal.accept(patient(me), dto.versionIds);
  }
}

/** Organisation staff: the same, for their own requests. Works before the organisation is verified. */
@ApiTags('Org · Support')
@ApiBearerAuth()
@UseRealm('org')
@Controller('org')
export class OrgSupportController {
  constructor(
    private readonly tickets: SupportTicketsService,
    private readonly broadcasts: BroadcastsService,
    private readonly legal: LegalService,
  ) {}

  @Get('support/tickets')
  list(@CurrentMember() me: RequestOrgMember): Promise<TicketSummaryView[]> {
    return this.tickets.list(staff(me));
  }

  @Post('support/tickets')
  @Throttle(LIMITS.supportCreate)
  create(@CurrentMember() me: RequestOrgMember, @Body() dto: CreateTicketDto): Promise<TicketView> {
    return this.tickets.create(staff(me), dto);
  }

  @Get('support/tickets/:id')
  get(@CurrentMember() me: RequestOrgMember, @Param('id', ParseUUIDPipe) id: string): Promise<TicketView> {
    return this.tickets.get(staff(me), id);
  }

  @Post('support/tickets/:id/messages')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.supportReply)
  reply(@CurrentMember() me: RequestOrgMember, @Param('id', ParseUUIDPipe) id: string, @Body() dto: TicketReplyDto): Promise<TicketView> {
    return this.tickets.reply(staff(me), id, dto);
  }

  // Announcements and terms work before two-factor setup (D-42), like GET /org/me; support requests need it.
  @Get('broadcasts')
  @AllowWithoutTwoFactor()
  activeBroadcasts(): Promise<ActiveBroadcastView[]> {
    return this.broadcasts.active('orgs');
  }

  @Get('legal')
  @AllowWithoutTwoFactor()
  legalStatus(@CurrentMember() me: RequestOrgMember): Promise<LegalVersionView[]> {
    return this.legal.status(staff(me));
  }

  @Post('legal/accept')
  @HttpCode(HttpStatus.OK)
  @AllowWithoutTwoFactor()
  acceptLegal(@CurrentMember() me: RequestOrgMember, @Body() dto: AcceptLegalDto): Promise<LegalVersionView[]> {
    return this.legal.accept(staff(me), dto.versionIds);
  }
}
