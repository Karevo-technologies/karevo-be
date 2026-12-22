import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { OrgDocumentType } from '@prisma/client';
import { Request, Response } from 'express';
import { Public } from '../../common/auth/decorators';
import { UseRealm } from '../../common/auth/realm';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { Page } from '../../common/pagination/pagination';
import {
  ADMIN_COOKIE,
  clearRealmCookie,
  isTrustedOrigin,
  readRealmCookie,
  setRealmCookie,
} from '../../common/sessions/realm-cookie';
import { endsSession } from '../../common/sessions/refresh-rotation';
import { LIMITS } from '../../common/throttle/limits';
import { Env } from '../../config/env';
import { clientContext } from '../auth/device';
import { ADMIN_SESSION, AdminRoles, ALL_ADMIN_ROLES, CurrentAdmin, RequestAdmin } from './admin-context';
import { AdminAuthService } from './admin-auth.service';
import { AdminOrgsService } from './admin-orgs.service';
import { AdminOversightService } from './admin-oversight.service';
import { AdminSecurityService } from './admin-security.service';
import { AdminTeamService } from './admin-team.service';
import { AdminUsersService } from './admin-users.service';
import {
  AcceptAdminInviteDto,
  AdminActionsQueryDto,
  SecurityEventsQueryDto,
  SecurityEventView,
  SecuritySummaryView,
  AdminActionView,
  AdminAuthResponse,
  AdminChallengeResponse,
  AdminConsentView,
  AdminInviteResult,
  AdminLoginDto,
  AdminOrgDetailView,
  AdminOrgView,
  AdminTeamMemberView,
  AdminTwoFactorDto,
  AdminUserView,
  AdminView,
  ChangeAdminPasswordDto,
  ChangeAdminRoleDto,
  CreateOrgDto,
  InviteAdminDto,
  InviteOrgAdminDto,
  ListAdminConsentsQueryDto,
  ListOrgsQueryDto,
  ListUsersQueryDto,
  NinDecisionDto,
  OverviewView,
  ReasonDto,
  RequestOrgChangesDto,
  RecordAccessQueryDto,
  RecordAccessView,
} from './dto/admin.dto';

@ApiTags('Admin · Auth')
@UseRealm('admin')
@Public()
@Controller('admin/auth')
export class AdminAuthController {
  private readonly cookieSecure: boolean;
  private readonly allowedOrigins: string[];

  constructor(
    private readonly auth: AdminAuthService,
    private readonly team: AdminTeamService,
    config: ConfigService<Env, true>,
  ) {
    this.cookieSecure = config.get('COOKIE_SECURE', { infer: true });
    this.allowedOrigins = config.get('CORS_ORIGINS', { infer: true });
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.login)
  login(@Body() dto: AdminLoginDto): Promise<AdminChallengeResponse> {
    return this.auth.login(dto);
  }

  /** Sets the password from a Team invite link. The admin then signs in and sets up MFA. */
  @Post('invite/accept')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.register)
  acceptInvite(@Body() dto: AcceptAdminInviteDto): Promise<{ email: string }> {
    return this.team.acceptInvite(dto);
  }

  @Post('2fa/verify')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.login)
  async verify(
    @Body() dto: AdminTwoFactorDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AdminAuthResponse> {
    const { body, refreshToken } = await this.auth.verifyTwoFactor(dto, clientContext(req));
    setRealmCookie(res, ADMIN_COOKIE, refreshToken, this.cookieSecure, ADMIN_SESSION.refreshTtlMs);
    return body;
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    this.assertTrustedOrigin(req);
    const token = readRealmCookie(req, ADMIN_COOKIE);
    if (!token) throw AppException.unauthenticated();
    try {
      const { body, refreshToken } = await this.auth.refresh(token);
      setRealmCookie(res, ADMIN_COOKIE, refreshToken, this.cookieSecure, ADMIN_SESSION.refreshTtlMs);
      return body;
    } catch (err) {
      if (endsSession(err)) clearRealmCookie(res, ADMIN_COOKIE, this.cookieSecure);
      throw err;
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    this.assertTrustedOrigin(req);
    await this.auth.logout(readRealmCookie(req, ADMIN_COOKIE));
    clearRealmCookie(res, ADMIN_COOKIE, this.cookieSecure);
  }

  private assertTrustedOrigin(req: Request) {
    if (!isTrustedOrigin(req, this.allowedOrigins)) {
      throw new AppException(HttpStatus.FORBIDDEN, ErrorCode.FORBIDDEN, 'Request origin not allowed.');
    }
  }
}

@ApiTags('Admin')
@ApiBearerAuth()
@UseRealm('admin')
@Controller('admin')
export class AdminController {
  constructor(
    private readonly auth: AdminAuthService,
    private readonly orgs: AdminOrgsService,
    private readonly users: AdminUsersService,
    private readonly oversight: AdminOversightService,
    private readonly securityLog: AdminSecurityService,
    private readonly team: AdminTeamService,
  ) {}

  @Get('me')
  @AdminRoles(...ALL_ADMIN_ROLES)
  me(@CurrentAdmin() admin: RequestAdmin): Promise<AdminView> {
    return this.auth.me(admin.id);
  }

  @Put('me/password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @AdminRoles(...ALL_ADMIN_ROLES)
  @Throttle(LIMITS.accountSecurity)
  changePassword(@CurrentAdmin() admin: RequestAdmin, @Body() dto: ChangeAdminPasswordDto): Promise<void> {
    return this.team.changePassword(admin, dto);
  }

  // ---------- Karevo admin team (super admins only) ----------

  @Get('admins')
  @AdminRoles('super_admin')
  listAdmins(): Promise<AdminTeamMemberView[]> {
    return this.team.list();
  }

  @Post('admins')
  @AdminRoles('super_admin')
  inviteAdmin(@CurrentAdmin() admin: RequestAdmin, @Body() dto: InviteAdminDto): Promise<AdminInviteResult> {
    return this.team.invite(admin, dto);
  }

  @Post('admins/:id/invite')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin')
  resendAdminInvite(@CurrentAdmin() admin: RequestAdmin, @Param('id', ParseUUIDPipe) id: string): Promise<{ inviteExpiresAt: string }> {
    return this.team.resendInvite(admin, id);
  }

  @Put('admins/:id/role')
  @AdminRoles('super_admin')
  changeAdminRole(@CurrentAdmin() admin: RequestAdmin, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ChangeAdminRoleDto): Promise<AdminTeamMemberView> {
    return this.team.changeRole(admin, id, dto.role);
  }

  @Post('admins/:id/disable')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin')
  disableAdmin(@CurrentAdmin() admin: RequestAdmin, @Param('id', ParseUUIDPipe) id: string): Promise<AdminTeamMemberView> {
    return this.team.disable(admin, id);
  }

  @Post('admins/:id/enable')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin')
  enableAdmin(@CurrentAdmin() admin: RequestAdmin, @Param('id', ParseUUIDPipe) id: string): Promise<AdminTeamMemberView> {
    return this.team.enable(admin, id);
  }

  @Post('admins/:id/reset-mfa')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin')
  resetAdminMfa(@CurrentAdmin() admin: RequestAdmin, @Param('id', ParseUUIDPipe) id: string): Promise<AdminTeamMemberView> {
    return this.team.resetMfa(admin, id);
  }

  @Get('overview')
  @AdminRoles(...ALL_ADMIN_ROLES)
  overview(): Promise<OverviewView> {
    return this.oversight.overview();
  }

  // ---------- organisations (§4.2) ----------

  @Post('orgs')
  @AdminRoles('super_admin', 'ops_support')
  createOrg(@CurrentAdmin() admin: RequestAdmin, @Body() dto: CreateOrgDto): Promise<{ org: AdminOrgView; inviteExpiresAt: string }> {
    return this.orgs.create(admin, dto);
  }

  @Get('orgs')
  @AdminRoles('super_admin', 'ops_support')
  listOrgs(@Query() query: ListOrgsQueryDto): Promise<Page<AdminOrgView>> {
    return this.orgs.list(query);
  }

  @Get('orgs/:id')
  @AdminRoles('super_admin', 'ops_support')
  getOrg(@Param('id', ParseUUIDPipe) id: string): Promise<AdminOrgDetailView> {
    return this.orgs.get(id);
  }

  @Post('orgs/:id/approve')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin', 'ops_support')
  approve(@CurrentAdmin() admin: RequestAdmin, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto): Promise<AdminOrgView> {
    return this.orgs.transition(admin, id, 'approve', dto);
  }

  @Post('orgs/:id/request-changes')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin', 'ops_support')
  requestOrgChanges(
    @CurrentAdmin() admin: RequestAdmin,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RequestOrgChangesDto,
  ): Promise<AdminOrgView> {
    return this.orgs.requestChanges(admin, id, dto);
  }

  @Get('orgs/:id/documents/:type')
  @AdminRoles('super_admin', 'ops_support')
  async orgDocument(
    @CurrentAdmin() admin: RequestAdmin,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('type', new ParseEnumPipe(OrgDocumentType)) type: OrgDocumentType,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { mimeType, data } = await this.orgs.document(admin, id, type);
    res.setHeader('Cache-Control', 'no-store');
    return new StreamableFile(data, { type: mimeType, disposition: 'attachment' });
  }

  @Post('orgs/:id/reject')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin', 'ops_support')
  reject(@CurrentAdmin() admin: RequestAdmin, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto): Promise<AdminOrgView> {
    return this.orgs.transition(admin, id, 'reject', dto);
  }

  @Post('orgs/:id/suspend')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin', 'ops_support')
  suspend(@CurrentAdmin() admin: RequestAdmin, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto): Promise<AdminOrgView> {
    return this.orgs.transition(admin, id, 'suspend', dto);
  }

  @Post('orgs/:id/reinstate')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin', 'ops_support')
  reinstate(@CurrentAdmin() admin: RequestAdmin, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto): Promise<AdminOrgView> {
    return this.orgs.transition(admin, id, 'reinstate', dto);
  }

  @Post('orgs/:id/admins')
  @AdminRoles('super_admin', 'ops_support')
  inviteOrgAdmin(@CurrentAdmin() admin: RequestAdmin, @Param('id', ParseUUIDPipe) id: string, @Body() dto: InviteOrgAdminDto): Promise<{ inviteExpiresAt: string }> {
    return this.orgs.inviteAdmin(admin, id, dto);
  }

  /** A lost phone, with no organisation admin to reset it (D-42). Super admins only. */
  @Post('orgs/:id/members/:memberId/reset-mfa')
  @HttpCode(HttpStatus.NO_CONTENT)
  @AdminRoles('super_admin')
  resetOrgMemberMfa(
    @CurrentAdmin() admin: RequestAdmin,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Body() dto: ReasonDto,
  ): Promise<void> {
    return this.orgs.resetMemberTwoFactor(admin, id, memberId, dto);
  }

  // ---------- patients (§4.3) ----------

  @Get('users')
  @AdminRoles('super_admin', 'ops_support')
  listUsers(@CurrentAdmin() admin: RequestAdmin, @Query() query: ListUsersQueryDto): Promise<Page<AdminUserView>> {
    return this.users.list(admin, query);
  }

  @Get('users/:karevoId')
  @AdminRoles('super_admin', 'ops_support')
  getUser(@CurrentAdmin() admin: RequestAdmin, @Param('karevoId') karevoId: string): Promise<AdminUserView> {
    return this.users.getByKarevoId(admin, karevoId);
  }

  @Post('users/:id/nin')
  @HttpCode(HttpStatus.OK)
  @AdminRoles('super_admin', 'ops_support')
  decideNin(@CurrentAdmin() admin: RequestAdmin, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NinDecisionDto): Promise<AdminUserView> {
    return this.users.decideNin(admin, id, dto);
  }

  // ---------- records, consent and audit (§4.4) ----------

  @Get('consents')
  @AdminRoles('super_admin', 'compliance_officer')
  consents(@Query() query: ListAdminConsentsQueryDto): Promise<Page<AdminConsentView>> {
    return this.oversight.consents(query);
  }

  @Get('audit/record-access')
  @AdminRoles('super_admin', 'compliance_officer')
  @Throttle(LIMITS.adminAudit)
  recordAccess(@Query() query: RecordAccessQueryDto): Promise<Page<RecordAccessView>> {
    return this.oversight.recordAccess(query);
  }

  @Get('audit/admin-actions')
  @AdminRoles('super_admin', 'compliance_officer')
  @Throttle(LIMITS.adminAudit)
  adminActions(@Query() query: AdminActionsQueryDto): Promise<Page<AdminActionView>> {
    return this.oversight.adminActions(query);
  }

  /** Sign-ins, sign-outs, failed attempts and blocked requests for every realm (D-38). */
  @Get('audit/security-events')
  @AdminRoles('super_admin', 'compliance_officer')
  @Throttle(LIMITS.adminAudit)
  securityEvents(@CurrentAdmin() admin: RequestAdmin, @Query() query: SecurityEventsQueryDto): Promise<Page<SecurityEventView>> {
    return this.securityLog.events(admin, query);
  }

  @Get('audit/security-summary')
  @AdminRoles('super_admin', 'compliance_officer')
  @Throttle(LIMITS.adminAudit)
  securitySummary(): Promise<SecuritySummaryView> {
    return this.securityLog.summary();
  }
}
