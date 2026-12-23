import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { BroadcastAudience, LegalAudience, LegalDocument, SupportTicketStatus } from '@prisma/client';
import { Trim } from '../../../common/validation/transforms';

export const SUBJECT_MAX = 120;
export const MESSAGE_MAX = 5000;

// ---------- support requests (patients and organisation staff) ----------

export class CreateTicketDto {
  @Trim() @IsString() @Length(3, SUBJECT_MAX, { message: `Write a subject of 3 to ${SUBJECT_MAX} characters` }) subject: string;
  @Trim() @IsString() @Length(10, MESSAGE_MAX, { message: `Write a message of 10 to ${MESSAGE_MAX} characters` }) message: string;
}

export class TicketReplyDto {
  @Trim() @IsString() @Length(1, MESSAGE_MAX, { message: `Write a message of up to ${MESSAGE_MAX} characters` }) message: string;
}

export interface TicketSummaryView {
  id: string;
  /** Shown as "#1042" */
  ref: number;
  subject: string;
  status: SupportTicketStatus;
  lastMessageAt: string;
  createdAt: string;
}

export interface TicketMessageView {
  id: string;
  /** Requesters see staff replies as "Karevo support", never a staff member's name. */
  from: 'you' | 'karevo';
  body: string;
  createdAt: string;
}

export interface TicketView extends TicketSummaryView {
  messages: TicketMessageView[];
}

// ---------- broadcasts ----------

export interface ActiveBroadcastView {
  id: string;
  title: string;
  body: string;
  createdAt: string;
}

// ---------- terms and privacy versions ----------

export interface LegalVersionView {
  id: string;
  document: LegalDocument;
  version: string;
  summary: string;
  body: string;
  publishedAt: string;
  /** When this account accepted it; null if not yet. */
  acceptedAt: string | null;
}

export class AcceptLegalDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsUUID('4', { each: true })
  versionIds: string[];
}

// ---------- admin ----------

export class AdminTicketListQueryDto {
  /** `active` = open or waiting (the default) */
  @IsOptional() @IsIn(['active', 'all', ...Object.values(SupportTicketStatus)]) status?: 'active' | 'all' | SupportTicketStatus;
}

export class AdminTicketUpdateDto {
  @IsOptional() @IsEnum(SupportTicketStatus) status?: SupportTicketStatus;
  /** Internal note for Karevo staff; empty clears it. */
  @IsOptional() @Trim() @IsString() @MaxLength(MESSAGE_MAX) note?: string;
}

export interface AdminTicketRequester {
  kind: 'patient' | 'org';
  name: string;
  /** Masked for patients, as everywhere else on the admin dashboard; staff see the work email. */
  email: string;
  /** Patients only */
  karevoId: string | null;
  /** Organisation staff only */
  orgName: string | null;
  orgStatus: string | null;
  orgRole: string | null;
}

export interface AdminTicketSummaryView extends TicketSummaryView {
  requester: AdminTicketRequester;
}

export interface AdminTicketMessageView {
  id: string;
  from: 'requester' | 'staff';
  /** The staff member who replied; null for the requester or a removed admin. */
  staffName: string | null;
  body: string;
  createdAt: string;
}

export interface AdminTicketView extends AdminTicketSummaryView {
  note: string | null;
  messages: AdminTicketMessageView[];
}

export const BROADCAST_DAYS = [1, 3, 7, 14, 30] as const;

export class CreateBroadcastDto {
  @Trim() @IsString() @Length(3, 80, { message: 'Write a title of 3 to 80 characters' }) title: string;
  @Trim() @IsString() @Length(3, 500, { message: 'Write a message of 3 to 500 characters' }) body: string;
  @IsEnum(BroadcastAudience) audience: BroadcastAudience;
  @Type(() => Number) @IsInt() @Min(1) @Max(30) @IsIn(BROADCAST_DAYS) days: number;
}

export interface AdminBroadcastView {
  id: string;
  title: string;
  body: string;
  audience: BroadcastAudience;
  createdAt: string;
  expiresAt: string;
  endedAt: string | null;
  createdByName: string;
  /** Still shown in the apps */
  active: boolean;
}

export class PublishLegalDto {
  @IsEnum(LegalDocument) document: LegalDocument;
  @IsEnum(LegalAudience) audience: LegalAudience;
  @Trim() @IsString() @Length(1, 20, { message: 'Write a version of up to 20 characters, e.g. 2.0' }) version: string;
  @Trim() @IsString() @Length(3, 500, { message: 'Summarise what changed in 3 to 500 characters' }) summary: string;
  @Trim() @IsString() @Length(50, 100_000, { message: 'Paste the full text (at least 50 characters)' }) body: string;
}

export interface AdminLegalVersionView {
  id: string;
  document: LegalDocument;
  audience: LegalAudience;
  version: string;
  summary: string;
  body: string;
  publishedAt: string;
  publishedByName: string;
  /** Newest for its document and audience */
  current: boolean;
  acceptedCount: number;
}

export interface AdminLegalOverview {
  versions: AdminLegalVersionView[];
  /** Accounts that would be asked to accept: active patients and active organisation staff. */
  totals: { patients: number; orgs: number };
}

export class AdminAcceptanceQueryDto {
  @IsOptional() @IsEnum(LegalDocument) document?: LegalDocument;
  @IsOptional() @IsEnum(LegalAudience) audience?: LegalAudience;
}

export interface AdminAcceptanceView {
  id: string;
  document: LegalDocument;
  audience: LegalAudience;
  version: string;
  accountName: string;
  /** Organisation name for staff */
  orgName: string | null;
  acceptedAt: string;
}

export interface AdminFeatureFlagView {
  key: string;
  label: string;
  description: string;
  enabled: boolean;
  updatedAt: string | null;
  updatedByName: string | null;
}

export class SetFeatureFlagDto {
  @IsBoolean() enabled: boolean;
}
