import { Type } from 'class-transformer';
import {
  IsJWT,
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  ConsentStatus,
  OrgDocumentType,
  OrgKind,
  OrgMemberStatus,
  OrgRole,
  OrgStatus,
  ShareCategory,
} from '@prisma/client';
import { CursorQueryDto } from '../../../common/pagination/pagination';
import { CONSENT_DAYS, PASSWORD_MESSAGE, PASSWORD_MIN } from '../../../common/validation/rules';
import { NormalizeEmail, Trim } from '../../../common/validation/transforms';
import { RecordContentView } from '../../records/record-content';
import { TEMPLATE_KEY_REGEX, TemplateFieldKind } from '../../records/record-templates';

/** A Karevo ID: KV- and three blocks of four random digits (docs/DECISIONS.md, D-35). */
export const KAREVO_ID_REGEX = /^KV-\d{4}-\d{4}-\d{4}$/;
export const KAREVO_ID_MESSAGE = 'Enter a Karevo ID like KV-1234-5678-9012';

/** Categories a record can be filed under (`full` is a consent scope, not a record category). */
export const RECORD_CATEGORIES = Object.values(ShareCategory).filter((c) => c !== 'full' && c !== 'id');

const PHONE_REGEX = /^\+?[0-9 ()-]{7,20}$/;
const PHONE_MESSAGE = 'Enter a valid phone number';

// ---------- auth ----------

export class AcceptInviteDto {
  @IsString()
  @Length(20, 200)
  token: string;

  @Trim()
  @IsString()
  @Length(2, 100)
  name: string;

  @IsString()
  @MinLength(PASSWORD_MIN, { message: PASSWORD_MESSAGE })
  @MaxLength(128)
  password: string;
}

export class StartOrgSignupDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  email: string;
}

export class ConfirmOrgSignupDto extends StartOrgSignupDto {
  @Trim()
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code from the email' })
  code: string;
}

/** Creates the organisation (pending) and its first admin. */
export class RegisterOrgDto extends StartOrgSignupDto {
  /** From POST /org/auth/register/verify */
  @IsString()
  @Length(20, 200)
  signupToken: string;

  @IsString()
  @MinLength(PASSWORD_MIN, { message: PASSWORD_MESSAGE })
  @MaxLength(128)
  password: string;

  /** The person signing up */
  @Trim()
  @IsString()
  @Length(2, 100, { message: 'Enter your full name' })
  name: string;

  @Trim()
  @IsString()
  @Length(2, 150, { message: "Enter your organisation's name" })
  orgName: string;

  @IsEnum(OrgKind, { message: 'Choose the type of organisation' })
  kind: OrgKind;

  @Trim()
  @Matches(PHONE_REGEX, { message: PHONE_MESSAGE })
  phone: string;

  /** Left out by public institutions, which have no CAC number */
  @IsOptional() @Trim() @IsString() @MaxLength(50) cacNumber?: string;
}

export class OrgLoginDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Enter a valid email address' })
  email: string;

  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password: string;
}

export class ForgotOrgPasswordDto extends StartOrgSignupDto {}

/** Sign-in step 2 when two-factor is on (D-39). */
/** A 6-digit app code, or a backup code like 7KQ2M-X9WHP (D-43). */
const SECOND_FACTOR = /^(\d{6}|[A-Za-z0-9]{5}[\s-]?[A-Za-z0-9]{5})$/;
const SECOND_FACTOR_MESSAGE = 'Enter the 6-digit code from your authenticator app, or a backup code';

export class OrgTwoFactorVerifyDto {
  @IsJWT() challengeToken: string;
  @Trim() @Matches(SECOND_FACTOR, { message: SECOND_FACTOR_MESSAGE }) code: string;
}

export class OrgTwoFactorSetupDto {
  @IsString() @MinLength(1) @MaxLength(128) password: string;
}

export class OrgTwoFactorCodeDto {
  @Trim() @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code from your authenticator app' }) code: string;
}

/** The password and an app code or backup code: to move to a new phone, or for new backup codes. */
export class OrgTwoFactorDisableDto {
  @Trim() @Matches(SECOND_FACTOR, { message: SECOND_FACTOR_MESSAGE }) code: string;
  @IsString() @MinLength(1) @MaxLength(128) password: string;
}

export interface OrgTwoFactorSetupResponse {
  /** otpauth:// link for the QR code */
  setupUri: string;
  /** The same secret, for typing into an app by hand */
  secret: string;
}

/** Login answers this instead of a session when two-factor is on. */
export interface OrgTwoFactorChallengeResponse {
  mfaRequired: true;
  challengeToken: string;
}

export class ResetOrgPasswordDto {
  @IsString()
  @Length(20, 200)
  token: string;

  @IsString()
  @MinLength(PASSWORD_MIN, { message: PASSWORD_MESSAGE })
  @MaxLength(128)
  newPassword: string;
}

// ---------- organisation profile and team ----------

export class UpdateOrgProfileDto {
  @IsOptional() @Trim() @IsString() @Length(2, 150) name?: string;
  @IsOptional() @IsEnum(OrgKind) kind?: OrgKind;
  @IsOptional() @Trim() @IsString() @MaxLength(50) cacNumber?: string;
  @IsOptional() @NormalizeEmail() @IsEmail() email?: string;
  @IsOptional() @Trim() @Matches(PHONE_REGEX, { message: PHONE_MESSAGE }) phone?: string;
  @IsOptional() @Trim() @IsString() @Length(2, 100) authorisedPerson?: string;
}

export class InviteMemberDto {
  @Trim()
  @IsString()
  @Length(2, 100)
  name: string;

  @NormalizeEmail()
  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  email: string;

  @IsEnum(OrgRole)
  role: OrgRole;
}

// ---------- patients, consent requests, records, visits ----------

export class CreateConsentRequestDto {
  /** Patient's Karevo ID, e.g. KV-2847-9931-4410 */
  @Trim()
  @Matches(KAREVO_ID_REGEX, { message: KAREVO_ID_MESSAGE })
  karevoId: string;

  @IsArray()
  @ArrayMinSize(1, { message: 'Choose at least one category' })
  @ArrayUnique()
  @IsEnum(ShareCategory, { each: true })
  scope: ShareCategory[];

  @Trim()
  @IsString()
  @Length(5, 500)
  purpose: string;

  @Type(() => Number)
  @IsInt()
  @IsIn(CONSENT_DAYS, { message: 'requestedDays must be one of 7, 30 or 90' })
  requestedDays: number;
}

export const ORG_CONSENT_TABS = ['pending', 'active', 'history'] as const;

export class ListOrgConsentsQueryDto extends CursorQueryDto {
  @IsIn(ORG_CONSENT_TABS)
  status: (typeof ORG_CONSENT_TABS)[number];
}

export class RedeemVisitDto {
  /** The string decoded from the patient's visit QR */
  @Trim()
  @IsString()
  @Length(10, 200)
  code: string;
}

/**
 * A record in one of three shapes (D-40): a built-in template's fields
 * (`templateKey` + `fields`), free text (`type`, `category`, `title`,
 * `summary`, `details`), or the organisation's own file, sent as
 * multipart to /records/file. A template record can carry a file too.
 */
export class UploadRecordDto {
  /** Defaults to the template's name */
  @IsOptional() @Trim() @IsString() @Length(2, 120) title?: string;

  /** Display type, e.g. "Blood Test Result". Set by the template when there is one. */
  @IsOptional() @Trim() @IsString() @Length(2, 100) type?: string;

  /** Defaults to the template's category */
  @IsOptional()
  @IsIn(RECORD_CATEGORIES, { message: `category must be one of ${RECORD_CATEGORIES.join(', ')}` })
  category?: ShareCategory;

  /** YYYY-MM-DD */
  @IsDateString({ strict: true })
  issuedDate: string;

  /** Written from the template's main fields when left out */
  @IsOptional() @Trim() @IsString() @Length(2, 500) summary?: string;
  @IsOptional() @IsString() @Length(1, 10_000) details?: string;
  @IsOptional() @IsString() @MaxLength(2_000) notes?: string;

  @IsOptional() @Matches(TEMPLATE_KEY_REGEX, { message: 'Choose one of the record templates' }) templateKey?: string;
  /** The template's fields, by key. Checked against the template in the service. */
  @IsOptional() @IsObject() fields?: Record<string, unknown>;
}

/** One field of an organisation's own template (D-41). Its key is made by the API. */
export class TemplateFieldDto {
  @IsString() @Length(1, 80, { message: 'Field names can be 1 to 80 characters' }) label: string;
  @IsString() @Length(1, 60, { message: 'Section names can be 1 to 60 characters' }) section: string;
  @IsIn(['text', 'longtext', 'date', 'choice'], { message: 'Choose what kind of answer this is' }) kind: TemplateFieldKind;
  @IsOptional() @IsBoolean() required?: boolean;
  @IsOptional() @IsString() @MaxLength(200) hint?: string;

  /** For `choice` */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20, { message: 'A field can have up to 20 choices' })
  @IsString({ each: true })
  @MaxLength(80, { each: true, message: 'Choices can be up to 80 characters' })
  options?: string[];
}

export class SaveRecordTemplateDto {
  @Trim() @IsString() @Length(2, 80, { message: 'Give the template a name of 2 to 80 characters' }) name: string;
  @IsOptional() @Trim() @IsString() @MaxLength(200) description?: string;
  @IsIn(RECORD_CATEGORIES, { message: 'Choose a category' }) category: ShareCategory;

  @IsArray()
  @ArrayMinSize(1, { message: 'Add at least one field' })
  @ArrayMaxSize(40, { message: 'A template can have up to 40 fields' })
  @ValidateNested({ each: true })
  @Type(() => TemplateFieldDto)
  fields: TemplateFieldDto[];
}

// ---------- response shapes ----------

export interface OrgProfileView {
  id: string;
  name: string;
  kind: OrgKind;
  status: OrgStatus;
  cacNumber: string | null;
  email: string | null;
  phone: string | null;
  authorisedPerson: string | null;
  createdAt: string;
}

export interface OrgDocumentView {
  type: OrgDocumentType;
  /** Needed before this kind of organisation can submit */
  required: boolean;
  file: { name: string; mimeType: string; size: number; uploadedAt: string } | null;
}

export interface OrgVerificationView {
  status: OrgStatus;
  /** Set while Karevo is reviewing; the documents can't change */
  submittedAt: string | null;
  /** What Karevo asked the organisation to fix */
  reviewMessage: string | null;
  documents: OrgDocumentView[];
}

export interface OrgSignupTokenResponse {
  signupToken: string;
}

export interface MemberView {
  id: string;
  name: string;
  email: string;
  role: OrgRole;
  status: OrgMemberStatus;
  createdAt: string;
  activatedAt: string | null;
  /** Authenticator codes are required at sign-in (D-39) */
  twoFactorEnabled: boolean;
}

export interface OrgMeView {
  member: MemberView;
  org: OrgProfileView;
}

export interface OrgAuthResponse {
  accessToken: string;
  expiresIn: number;
  me: OrgMeView;
  /** Set when sign-in used a backup code (D-43) */
  backupCodesLeft?: number;
}

export interface InviteResult {
  member: MemberView;
  /**
   * Link the invitee opens to set a password. Returned until email delivery is
   * live, so the inviter can pass it on (docs/DECISIONS.md D-26).
   */
  inviteUrl: string;
}

export interface PatientRef {
  karevoId: string;
  name: string;
}

export interface PatientLookupView extends PatientRef {
  /** Scopes covered by this organisation's active consents */
  activeScopes: ShareCategory[];
  /** End of this organisation's current visit grant, if any */
  visitExpiresAt: string | null;
}

export interface OrgConsentView {
  id: string;
  patient: PatientRef;
  scope: ShareCategory[];
  purpose: string;
  status: ConsentStatus;
  requestedDays: number;
  requestedAt: string;
  requestedBy: { id: string; name: string } | null;
  grantedDays: number | null;
  expiresAt: string | null;
  resolvedAt: string | null;
  /** Patient's note when declining or revoking */
  note: string | null;
}

export interface OrgRecordView extends RecordContentView {
  id: string;
  title: string | null;
  type: string;
  category: ShareCategory;
  issuedBy: { id: string; name: string; kind: OrgKind };
  issuedDate: string;
  summary: string;
  details: string;
  notes: string | null;
  /** The staff member who wrote it; null when their account was removed. */
  recordedBy: string | null;
  receivedAt: string;
}

export interface PatientRecordsView {
  patient: PatientRef;
  via: 'consent' | 'visit';
  records: OrgRecordView[];
}

export interface UploadedRecordView {
  id: string;
  title: string | null;
  type: string;
  category: ShareCategory;
  patient: PatientRef;
  uploadedBy: { id: string; name: string } | null;
  issuedDate: string;
  receivedAt: string;
}

export interface VisitView {
  visitId: string;
  patient: PatientRef;
  expiresAt: string;
}

export interface OrgActivityView {
  id: string;
  action: string;
  description: string;
  status: string;
  member: { id: string; name: string } | null;
  occurredAt: string;
}

export interface OrgSummaryView {
  pendingRequests: number;
  activeConsents: number;
  declinedRequests: number;
  recordsUploaded: number;
  activeVisits: number;
}
