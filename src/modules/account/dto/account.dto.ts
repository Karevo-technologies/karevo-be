import { applyDecorators } from '@nestjs/common';
import { IsBoolean, IsOptional, IsString, Length, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import {
  PASSWORD_MESSAGE,
  PASSWORD_MIN,
  PIN_MESSAGE,
  PIN_REGEX,
} from '../../../common/validation/rules';
import { Trim } from '../../../common/validation/transforms';

/** Preset avatar ids the apps ship artwork for: av-01 … av-24. */
export const AVATAR_ID = /^av-(0[1-9]|1[0-9]|2[0-4])$/;

/** Send only what changes. `avatar: null` goes back to initials. */
export class UpdateMeDto {
  @IsOptional()
  @Trim()
  @IsString()
  @Length(2, 100)
  name?: string;

  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @Matches(AVATAR_ID, { message: 'Choose one of the avatars shown' })
  avatar?: string | null;
}

/**
 * An account made with Google has no password until it sets one (`hasPassword`
 * false in GET /me). It confirms sensitive changes with this instead: a
 * one-time code from Google's popup, signing in to the same Google account.
 */
const GoogleCode = () => applyDecorators(IsOptional(), IsString(), Length(10, 2048));

/**
 * For an account made with Apple that has no password: a fresh ID token from
 * Apple's popup, for the same Apple ID. Checked with the nonce cookie from
 * GET /auth/apple/nonce.
 */
const AppleIdToken = () => applyDecorators(IsOptional(), IsString(), Length(20, 5000));

export class ChangePasswordDto {
  /** Required when the account has a password. */
  @IsOptional()
  @IsString()
  @MinLength(1)
  currentPassword?: string;

  /** Instead of currentPassword, for an account without one: sets its first password. */
  @GoogleCode()
  googleCode?: string;

  /** Or, for an account made with Apple: a fresh Apple ID token. */
  @AppleIdToken()
  appleIdToken?: string;

  @IsString()
  @MinLength(PASSWORD_MIN, { message: PASSWORD_MESSAGE })
  @MaxLength(128)
  newPassword: string;
}

export class SetPinDto {
  /** Required when the account already has a PIN; omit to set the first PIN. */
  @IsOptional()
  @Matches(PIN_REGEX, { message: PIN_MESSAGE })
  currentPin?: string;

  /** Required when setting the first PIN instead of `currentPin`. */
  @IsOptional()
  @IsString()
  password?: string;

  /** Instead of `password`, for an account without one. */
  @GoogleCode()
  googleCode?: string;

  /** Or, for an account made with Apple: a fresh Apple ID token. */
  @AppleIdToken()
  appleIdToken?: string;

  @Matches(PIN_REGEX, { message: PIN_MESSAGE })
  newPin: string;
}

export class VerifyPinDto {
  @Matches(PIN_REGEX, { message: PIN_MESSAGE })
  pin: string;
}

export class SetTwoFactorDto {
  @IsBoolean()
  enabled: boolean;

  /** Turning 2FA off needs either the password or a current code. */
  @IsOptional()
  @IsString()
  password?: string;

  @IsOptional()
  @Matches(/^\d{6}$/, { message: 'Code must be 6 digits' })
  code?: string;

  /** Instead of `password`, for an account without one. */
  @GoogleCode()
  googleCode?: string;

  /** Or, for an account made with Apple: a fresh Apple ID token. */
  @AppleIdToken()
  appleIdToken?: string;
}

export class ConfirmTwoFactorDto {
  @Matches(/^\d{6}$/, { message: 'Code must be 6 digits' })
  code: string;
}

export class DeactivateDto {
  /** Required when the account has a password. */
  @IsOptional()
  @IsString()
  @MinLength(1)
  password?: string;

  /** Instead of `password`, for an account without one. */
  @GoogleCode()
  googleCode?: string;

  /** Or, for an account made with Apple: a fresh Apple ID token. */
  @AppleIdToken()
  appleIdToken?: string;
}

export interface TwoFactorSetupResponse {
  enabled: boolean;
  /** otpauth:// URI for the QR code, present while setup awaits confirmation */
  setupUri?: string;
}

export interface SummaryResponse {
  totalRecords: number;
  pendingRequests: number;
  activeConsents: number;
  declined: number;
}

export interface IdCardResponse {
  karevoId: string;
  name: string;
  /** Unmasked: the only endpoint that returns the full NIN */
  nin: string | null;
  ninStatus: string;
}
