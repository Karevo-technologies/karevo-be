import { Type } from 'class-transformer';
import {
  IsDateString,
  IsEmail,
  IsEnum,
  IsIn,
  IsJWT,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { AccessVia, AdminRole, AdminStatus, ConsentStatus, NinStatus, OrgKind, OrgStatus, ShareCategory } from '@prisma/client';
import { CursorQueryDto } from '../../../common/pagination/pagination';
import { SECURITY_EVENTS } from '../../../security/security-events';
import { NormalizeEmail, Trim } from '../../../common/validation/transforms';
import { KAREVO_ID_MESSAGE, KAREVO_ID_REGEX } from '../../org/dto/org.dto';
import { OrgDocumentView } from '../../org/dto/org.dto';
import { REASON_CODES, ReasonCode } from '../admin-context';

// ---------- auth ----------

export class AdminLoginDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Enter a valid email address' })
  email: string;

  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password: string;
}

export class AdminTwoFactorDto {
  @IsJWT()
  challengeToken: string;

  @Matches(/^\d{6}$/, { message: 'Code must be 6 digits' })
  code: string;
}

/** Sign-in step 1 result. MFA is always required; on first sign-in it must be set up. */
export interface AdminChallengeResponse {
  mfaRequired: true;
  /** True on first sign-in: show `setupUri` as a QR for the authenticator app. */
  mfaSetupRequired: boolean;
  setupUri?: string;
  challengeToken: string;
}

export interface AdminView {
  id: string;
  email: string;
  name: string;
  role: AdminRole;
}

export interface AdminAuthResponse {
  accessToken: string;
  expiresIn: number;
  admin: AdminView;
}

// ---------- reasons ----------

/** Every state-changing admin action carries a reason code (admin spec §6). */
export class ReasonDto {
  @IsIn(REASON_CODES)
  reasonCode: ReasonCode;

  @ValidateIf((o: ReasonDto) => o.reasonCode === 'other' || o.note !== undefined)
  @Trim()
  @IsString()
  @Length(3, 1000, { message: 'Add a note (at least 3 characters) when the reason is "other"' })
  note?: string;
}

// ---------- organisations ----------

export class FirstOrgAdminDto {
  @Trim() @IsString() @Length(2, 100) name: string;
  @NormalizeEmail() @IsEmail({}, { message: 'Enter a valid email address' }) email: string;
}

export class CreateOrgDto extends ReasonDto {
  @Trim() @IsString() @Length(2, 150) name: string;
  @IsEnum(OrgKind) kind: OrgKind;
  @IsOptional() @Trim() @IsString() @MaxLength(50) cacNumber?: string;
  @IsOptional() @NormalizeEmail() @IsEmail() email?: string;
  @IsOptional() @Trim() @Matches(/^\+?[0-9 ()-]{7,20}$/, { message: 'Enter a valid phone number' }) phone?: string;
  @IsOptional() @Trim() @IsString() @Length(2, 100) authorisedPerson?: string;

  /** Invited as the organisation's first admin */
  @ValidateNested()
  @Type(() => FirstOrgAdminDto)
  firstAdmin: FirstOrgAdminDto;
}

export class InviteOrgAdminDto extends ReasonDto {
  @Trim() @IsString() @Length(2, 100) name: string;
  @NormalizeEmail() @IsEmail({}, { message: 'Enter a valid email address' }) email: string;
}

export class ListOrgsQueryDto extends CursorQueryDto {
  @IsOptional() @IsEnum(OrgStatus) status?: OrgStatus;
  /** With `pending`: `true` for those ready to review, `false` for those still gathering documents */
  @IsOptional() @IsIn(['true', 'false']) submitted?: 'true' | 'false';
  /** Name contains */
  @IsOptional() @Trim() @IsString() @MaxLength(100) q?: string;
}

/** Sends an organisation back to fix its documents. `message` is emailed and shown to it. */
export class RequestOrgChangesDto {
  @IsIn(REASON_CODES)
  reasonCode: ReasonCode;

  @Trim()
  @IsString()
  @Length(10, 1000, { message: 'Tell the organisation what to fix (at least 10 characters)' })
  message: string;
}

export const ORG_TRANSITIONS = ['approve', 'reject', 'suspend', 'reinstate'] as const;
export type OrgTransition = (typeof ORG_TRANSITIONS)[number];

export interface AdminOrgView {
  id: string;
  name: string;
  kind: OrgKind;
  status: OrgStatus;
  statusReason: string | null;
  cacNumber: string | null;
  email: string | null;
  phone: string | null;
  authorisedPerson: string | null;
  memberCount: number;
  /** When its documents were sent for review; null while it is still gathering them */
  submittedAt: string | null;
  createdAt: string;
}

export interface AdminOrgDetailView extends AdminOrgView {
  documents: OrgDocumentView[];
  /** What we last asked the organisation to fix */
  reviewMessage: string | null;
  members: { id: string; name: string; email: string; role: string; status: string; activatedAt: string | null; twoFactorEnabled: boolean }[];
  stats: { pendingRequests: number; activeConsents: number; recordsIssued: number; recordAccesses30d: number };
}

// ---------- patients ----------

export class NinDecisionDto extends ReasonDto {
  @IsIn(['verified', 'failed'])
  decision: Extract<NinStatus, 'verified' | 'failed'>;
}

/** Account metadata only: no record contents and no full NIN (admin spec §3, ops role). */
export interface AdminUserView {
  id: string;
  karevoId: string;
  name: string;
  emailMasked: string;
  ninMasked: string | null;
  ninStatus: NinStatus;
  twoFactorEnabled: boolean;
  createdAt: string;
  deactivatedAt: string | null;
  counts: { records: number; pendingConsents: number; activeConsents: number };
}

export class ListUsersQueryDto extends CursorQueryDto {
  /** e.g. `pending`: sign-ups waiting for manual NIN verification */
  @IsOptional() @IsEnum(NinStatus) ninStatus?: NinStatus;
}

// ---------- oversight ----------

export class ListAdminConsentsQueryDto extends CursorQueryDto {
  @IsOptional() @IsEnum(ConsentStatus) status?: ConsentStatus;
  @IsOptional() @IsUUID() orgId?: string;
  @IsOptional() @Trim() @Matches(KAREVO_ID_REGEX, { message: KAREVO_ID_MESSAGE }) karevoId?: string;
}

export interface AdminConsentView {
  id: string;
  patient: { karevoId: string };
  org: { id: string; name: string };
  scope: ShareCategory[];
  purpose: string;
  status: ConsentStatus;
  requestedAt: string;
  resolvedAt: string | null;
  expiresAt: string | null;
  /** Patient's reason when declining or revoking */
  note: string | null;
}

export class RecordAccessQueryDto extends CursorQueryDto {
  @IsOptional() @Trim() @Matches(KAREVO_ID_REGEX, { message: KAREVO_ID_MESSAGE }) karevoId?: string;
  @IsOptional() @IsUUID() orgId?: string;
  @IsOptional() @IsEnum(AccessVia) via?: AccessVia;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
}

export interface RecordAccessView {
  id: string;
  patient: { karevoId: string };
  record: { id: string; type: string };
  org: { id: string; name: string } | null;
  member: { id: string; name: string } | null;
  admin: { id: string; name: string } | null;
  via: AccessVia;
  consentId: string | null;
  visitGrantId: string | null;
  reasonCode: string | null;
  accessedAt: string;
}

export class AdminActionsQueryDto extends CursorQueryDto {
  @IsOptional() @IsUUID() adminId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(60) action?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(40) targetType?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(60) targetId?: string;
}

export class SecurityEventsQueryDto extends CursorQueryDto {
  @IsOptional() @IsIn(['patient', 'org', 'admin', 'system']) realm?: string;
  @IsOptional() @IsIn(SECURITY_EVENTS) event?: string;
  @IsOptional() @IsIn(['success', 'failure', 'blocked']) outcome?: string;
  /** Only failures and blocked requests. */
  @IsOptional() @IsIn(['true']) problems?: string;
  @IsOptional() @NormalizeEmail() @IsEmail() @MaxLength(254) email?: string;
  @IsOptional() @Trim() @Matches(/^[0-9a-fA-F:.]{3,45}$/, { message: 'Enter an IP address' }) ip?: string;
  @IsOptional() @IsUUID() actorId?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
}

export interface SecurityEventView {
  id: string;
  occurredAt: string;
  realm: string;
  event: string;
  outcome: string;
  /** The account the event is about: Karevo ID for patients, name for staff and admins. */
  actor: { id: string; label: string; detail: string | null } | null;
  emailHint: string | null;
  ip: string | null;
  forwardedFor: string | null;
  device: string | null;
  path: string | null;
  reason: string | null;
  sessionId: string | null;
}

export interface SecuritySummaryView {
  since: string;
  signIns: number;
  failedSignIns: number;
  rateLimited: number;
  tokenReuse: number;
  accessDenied: number;
  passwordResets: number;
  /** IPs with 5 or more failures in the period. */
  flaggedIps: { ip: string; failures: number }[];
  /** Addresses with 5 or more failed sign-in steps in the period. */
  flaggedAccounts: { emailHint: string; failures: number }[];
}

export interface AdminActionView {
  id: string;
  admin: { id: string; name: string; role: AdminRole };
  action: string;
  targetType: string;
  targetId: string;
  reasonCode: string;
  note: string | null;
  occurredAt: string;
}

export interface OverviewView {
  orgs: Record<OrgStatus, number>;
  /** Pending organisations that have sent their documents */
  orgsToReview: number;
  activeOrgMembers: number;
  /** ninPending: NIN given and waiting for an admin; patients without a NIN aren't counted */
  patients: { total: number; ninVerified: number; ninPending: number };
  records: number;
  consents: { pending: number; active: number };
  recordAccesses: { last7d: number; last30d: number };
  generatedAt: string;
}

// ---------- admin team ----------

/** Admin passwords guard every patient record, so they are longer than patient passwords. */
export const ADMIN_PASSWORD_MIN = 12;

export class AcceptAdminInviteDto {
  @IsString()
  @Length(20, 200)
  token: string;

  @IsString()
  @Length(ADMIN_PASSWORD_MIN, 128, { message: `Use at least ${ADMIN_PASSWORD_MIN} characters` })
  password: string;
}

export class ChangeAdminPasswordDto {
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  currentPassword: string;

  @IsString()
  @Length(ADMIN_PASSWORD_MIN, 128, { message: `Use at least ${ADMIN_PASSWORD_MIN} characters` })
  newPassword: string;
}

export class InviteAdminDto {
  @Trim() @IsString() @Length(2, 100) name: string;
  @NormalizeEmail() @IsEmail({}, { message: 'Enter a valid email address' }) email: string;
  @IsEnum(AdminRole) role: AdminRole;
}

export class ChangeAdminRoleDto {
  @IsEnum(AdminRole) role: AdminRole;
}

export interface AdminTeamMemberView extends AdminView {
  status: AdminStatus;
  /** Authenticator app confirmed */
  mfaEnabled: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface AdminInviteResult {
  admin: AdminTeamMemberView;
  /** When the emailed invite link stops working. The link itself goes only to the invitee's inbox (D-26). */
  inviteExpiresAt: string;
}
