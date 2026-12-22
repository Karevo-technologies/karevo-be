import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { OrgDocumentType } from '@prisma/client';
import type { Response } from 'express';
import { sendFile } from '../../common/http/send-file';
import { createValidationPipe } from '../../common/validation/validation';
import { RecordTemplate } from '../records/record-templates';
import { UseRealm } from '../../common/auth/realm';
import { AppException } from '../../common/errors/app.exception';
import { CursorQueryDto, Page } from '../../common/pagination/pagination';
import { LIMITS } from '../../common/throttle/limits';
import {
  CreateConsentRequestDto,
  InviteMemberDto,
  InviteResult,
  ListOrgConsentsQueryDto,
  MemberView,
  OrgActivityView,
  OrgConsentView,
  OrgMeView,
  OrgProfileView,
  OrgSummaryView,
  OrgTwoFactorCodeDto,
  OrgTwoFactorDisableDto,
  OrgTwoFactorSetupDto,
  OrgTwoFactorSetupResponse,
  OrgVerificationView,
  PatientLookupView,
  PatientRecordsView,
  RedeemVisitDto,
  SaveRecordTemplateDto,
  UpdateOrgProfileDto,
  UploadedRecordView,
  UploadRecordDto,
  VisitView,
} from './dto/org.dto';
import { AllowWithoutTwoFactor, CurrentMember, OrgRoles, RequestOrgMember, RequireVerifiedOrg } from './org-context';
import { OrgTwoFactorService } from './org-two-factor.service';
import { MAX_DOCUMENT_BYTES } from './org-documents';
import { OrgPatientsService } from './org-patients.service';
import { OrgTemplatesService } from './org-templates.service';
import { OrgService } from './org.service';
import { DocumentFile, OrgVerificationService } from './org-verification.service';

@ApiTags('Org · Account & team')
@ApiBearerAuth()
@UseRealm('org')
@Controller('org')
export class OrgController {
  constructor(
    private readonly org: OrgService,
    private readonly verification: OrgVerificationService,
    private readonly twoFactor: OrgTwoFactorService,
  ) {}

  @Get('me')
  @AllowWithoutTwoFactor()
  getMe(@CurrentMember() me: RequestOrgMember): Promise<OrgMeView> {
    return this.org.getMe(me);
  }

  @Get('summary')
  getSummary(@CurrentMember() me: RequestOrgMember): Promise<OrgSummaryView> {
    return this.org.getSummary(me);
  }

  @Get('activity')
  listActivity(@CurrentMember() me: RequestOrgMember, @Query() query: CursorQueryDto): Promise<Page<OrgActivityView>> {
    return this.org.listActivity(me, query);
  }

  @Get('profile')
  getProfile(@CurrentMember() me: RequestOrgMember): Promise<OrgProfileView> {
    return this.org.getProfile(me);
  }

  @Patch('profile')
  @OrgRoles('admin')
  updateProfile(@CurrentMember() me: RequestOrgMember, @Body() dto: UpdateOrgProfileDto): Promise<OrgProfileView> {
    return this.org.updateProfile(me, dto);
  }

  // ---------- verification (D-36) ----------

  @Get('verification')
  getVerification(@CurrentMember() me: RequestOrgMember): Promise<OrgVerificationView> {
    return this.verification.get(me);
  }

  /** multipart/form-data with one `file`: PDF, JPG or PNG, up to 4 MB. Replaces the last one of that type. */
  @Put('verification/documents/:type')
  @OrgRoles('admin')
  @Throttle(LIMITS.orgDocument)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 0 } }))
  uploadDocument(
    @CurrentMember() me: RequestOrgMember,
    @Param('type', new ParseEnumPipe(OrgDocumentType)) type: OrgDocumentType,
    @UploadedFile() file: DocumentFile | undefined,
  ): Promise<OrgVerificationView> {
    return this.verification.upload(me, type, file);
  }

  @Delete('verification/documents/:type')
  @OrgRoles('admin')
  removeDocument(
    @CurrentMember() me: RequestOrgMember,
    @Param('type', new ParseEnumPipe(OrgDocumentType)) type: OrgDocumentType,
  ): Promise<OrgVerificationView> {
    return this.verification.remove(me, type);
  }

  @Post('verification/submit')
  @HttpCode(HttpStatus.OK)
  @OrgRoles('admin')
  submitVerification(@CurrentMember() me: RequestOrgMember): Promise<OrgVerificationView> {
    return this.verification.submit(me);
  }

  // ---------- team ----------

  // ---------- your own account (D-39) ----------

  @Post('me/2fa/setup')
  @AllowWithoutTwoFactor()
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.accountSecurity)
  setupTwoFactor(@CurrentMember() me: RequestOrgMember, @Body() dto: OrgTwoFactorSetupDto): Promise<OrgTwoFactorSetupResponse> {
    return this.twoFactor.setup(me, dto);
  }

  @Post('me/2fa/confirm')
  @AllowWithoutTwoFactor()
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.accountSecurity)
  confirmTwoFactor(@CurrentMember() me: RequestOrgMember, @Body() dto: OrgTwoFactorCodeDto) {
    return this.twoFactor.confirm(me, dto.code);
  }

  @Post('me/2fa/disable')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.accountSecurity)
  disableTwoFactor(@CurrentMember() me: RequestOrgMember, @Body() dto: OrgTwoFactorDisableDto) {
    return this.twoFactor.disable(me, dto);
  }

  /** How many backup codes are left (D-43). */
  @Get('me/2fa')
  twoFactorStatus(@CurrentMember() me: RequestOrgMember): Promise<{ backupCodesLeft: number }> {
    return this.twoFactor.status(me);
  }

  /** New backup codes, replacing the old ones. Shown once. */
  @Post('me/2fa/backup-codes')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.accountSecurity)
  newBackupCodes(@CurrentMember() me: RequestOrgMember, @Body() dto: OrgTwoFactorDisableDto): Promise<{ backupCodes: string[] }> {
    return this.twoFactor.newBackupCodes(me, dto);
  }

  /** An admin clears a teammate's two-factor after a lost phone. */
  @Post('members/:id/2fa/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  @OrgRoles('admin')
  resetMemberTwoFactor(@CurrentMember() me: RequestOrgMember, @Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.twoFactor.resetForMember(me, id);
  }

  @Get('members')
  listMembers(@CurrentMember() me: RequestOrgMember): Promise<MemberView[]> {
    return this.org.listMembers(me);
  }

  // Invites email people under the organisation's name, so Karevo must have verified it (D-36).
  @Post('members')
  @OrgRoles('admin')
  @RequireVerifiedOrg()
  inviteMember(@CurrentMember() me: RequestOrgMember, @Body() dto: InviteMemberDto): Promise<InviteResult> {
    return this.org.inviteMember(me, dto);
  }

  @Post('members/:id/invite')
  @HttpCode(HttpStatus.OK)
  @OrgRoles('admin')
  @RequireVerifiedOrg()
  resendInvite(@CurrentMember() me: RequestOrgMember, @Param('id', ParseUUIDPipe) id: string): Promise<InviteResult> {
    return this.org.resendInvite(me, id);
  }

  @Delete('members/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @OrgRoles('admin')
  removeMember(@CurrentMember() me: RequestOrgMember, @Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.org.removeMember(me, id);
  }
}

/** Patient-facing work. Every route needs the organisation approved by Karevo. */
@ApiTags('Org · Patients & records')
@ApiBearerAuth()
@UseRealm('org')
@RequireVerifiedOrg()
@Controller('org')
export class OrgPatientsController {
  constructor(
    private readonly patients: OrgPatientsService,
    private readonly templates: OrgTemplatesService,
  ) {}

  @Get('patients/:karevoId')
  @Throttle(LIMITS.patientLookup)
  lookup(@CurrentMember() me: RequestOrgMember, @Param('karevoId') karevoId: string): Promise<PatientLookupView> {
    return this.patients.lookup(me, karevoId);
  }

  @Get('patients/:karevoId/records')
  patientRecords(@CurrentMember() me: RequestOrgMember, @Param('karevoId') karevoId: string): Promise<PatientRecordsView> {
    return this.patients.patientRecords(me, karevoId);
  }

  @Post('patients/:karevoId/records')
  uploadRecord(
    @CurrentMember() me: RequestOrgMember,
    @Param('karevoId') karevoId: string,
    @Body() dto: UploadRecordDto,
  ): Promise<UploadedRecordView> {
    return this.patients.uploadRecord(me, karevoId, dto);
  }

  /** The built-in record templates (D-40), then the organisation's own (D-41). */
  @Get('record-templates')
  recordTemplates(@CurrentMember() me: RequestOrgMember): Promise<RecordTemplate[]> {
    return this.templates.list(me);
  }

  @Post('record-templates')
  @OrgRoles('admin')
  createTemplate(@CurrentMember() me: RequestOrgMember, @Body() dto: SaveRecordTemplateDto): Promise<RecordTemplate> {
    return this.templates.create(me, dto);
  }

  /** Replaces the template. Records already sent don't change. */
  @Put('record-templates/:id')
  @OrgRoles('admin')
  updateTemplate(
    @CurrentMember() me: RequestOrgMember,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveRecordTemplateDto,
  ): Promise<RecordTemplate> {
    return this.templates.update(me, id, dto);
  }

  @Delete('record-templates/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @OrgRoles('admin')
  deleteTemplate(@CurrentMember() me: RequestOrgMember, @Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.templates.remove(me, id);
  }

  /**
   * multipart/form-data: `file` (PDF, JPG or PNG, up to 4 MB) and `data`, the
   * same JSON as POST /records. The organisation's own format of a record.
   */
  @Post('patients/:karevoId/records/file')
  @Throttle(LIMITS.orgDocument)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 1, fieldSize: 64 * 1024 } }))
  async uploadRecordWithFile(
    @CurrentMember() me: RequestOrgMember,
    @Param('karevoId') karevoId: string,
    @UploadedFile() file: DocumentFile | undefined,
    @Body('data') data: unknown,
  ): Promise<UploadedRecordView> {
    if (!file) throw AppException.validation({ file: 'Choose a file to attach.' });
    let parsed: unknown;
    try {
      parsed = JSON.parse(typeof data === 'string' ? data : '');
    } catch {
      throw AppException.validation({ data: 'Send the record details as JSON in "data".' });
    }
    const dto = (await createValidationPipe().transform(parsed, { type: 'body', metatype: UploadRecordDto })) as UploadRecordDto;
    return this.patients.uploadRecord(me, karevoId, dto, file);
  }

  /** A record's attached file. Needs a visit or consent, like the record; audited. */
  @Get('records/:id/attachment')
  async recordAttachment(
    @CurrentMember() me: RequestOrgMember,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
  ): Promise<void> {
    sendFile(res, await this.patients.recordAttachment(me, id));
  }

  @Get('records')
  listUploads(@CurrentMember() me: RequestOrgMember, @Query() query: CursorQueryDto): Promise<Page<UploadedRecordView>> {
    return this.patients.listUploads(me, query);
  }

  @Post('consent-requests')
  createConsentRequest(@CurrentMember() me: RequestOrgMember, @Body() dto: CreateConsentRequestDto): Promise<OrgConsentView> {
    return this.patients.createConsentRequest(me, dto);
  }

  @Get('consent-requests')
  listConsentRequests(@CurrentMember() me: RequestOrgMember, @Query() query: ListOrgConsentsQueryDto): Promise<Page<OrgConsentView>> {
    return this.patients.listConsentRequests(me, query);
  }

  @Get('consent-requests/:id')
  getConsentRequest(@CurrentMember() me: RequestOrgMember, @Param('id', ParseUUIDPipe) id: string): Promise<OrgConsentView> {
    return this.patients.getConsentRequest(me, id);
  }

  @Get('consent-requests/:id/records')
  consentRecords(@CurrentMember() me: RequestOrgMember, @Param('id', ParseUUIDPipe) id: string): Promise<PatientRecordsView> {
    return this.patients.consentRecords(me, id);
  }

  @Post('visits')
  @Throttle(LIMITS.patientLookup)
  redeemVisit(@CurrentMember() me: RequestOrgMember, @Body() dto: RedeemVisitDto): Promise<VisitView> {
    return this.patients.redeemVisit(me, dto);
  }
}
