import { Type } from 'class-transformer';
import { IsEmail, IsJWT, IsOptional, IsString, Length, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { UserView } from '../../../common/presenters/user.presenter';
import {
  NIN_MESSAGE,
  NIN_REGEX,
  PASSWORD_MESSAGE,
  PASSWORD_MIN,
} from '../../../common/validation/rules';
import { NormalizeEmail, Trim } from '../../../common/validation/transforms';

export class RegisterDto {
  @Trim()
  @IsString()
  @Length(2, 100)
  name: string;

  @NormalizeEmail()
  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  email: string;

  /** 11-digit National Identification Number. Optional until KYC ships. */
  @IsOptional()
  @Matches(NIN_REGEX, { message: NIN_MESSAGE })
  nin?: string;

  @IsString()
  @MinLength(PASSWORD_MIN, { message: PASSWORD_MESSAGE })
  @MaxLength(128)
  password: string;

  /** From POST /auth/register/verify: proves the email address. Works once, for 30 minutes. */
  @IsString({ message: 'Confirm your email address first.' })
  @Length(20, 200, { message: 'Confirm your email address first.' })
  signupToken: string;
}

const EMAIL_CODE = /^\d{6}$/;
const EMAIL_CODE_MESSAGE = 'Enter the 6-digit code from the email';

/** Sign-up step 1: email a code to this address. */
export class StartSignupDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  email: string;
}

/** Sign-up step 2: the code from that email. */
export class ConfirmSignupDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  email: string;

  @Matches(EMAIL_CODE, { message: EMAIL_CODE_MESSAGE })
  code: string;
}

/** An older account confirming its address at sign-in. */
export class EmailCodeDto {
  /** `challengeToken` from the login response */
  @IsJWT()
  challengeToken: string;

  @Matches(EMAIL_CODE, { message: EMAIL_CODE_MESSAGE })
  code: string;
}

export class ResendEmailCodeDto {
  @IsJWT()
  challengeToken: string;
}

export class LoginDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Enter a valid email address' })
  email: string;

  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password: string;

  /** Ignored: sign-in is email and password. Accepted so older app versions keep working. */
  @IsOptional()
  @IsString()
  @MaxLength(32)
  nin?: string;
}

export class GoogleAuthDto {
  /** One-time authorization code from Google Identity Services (`initCodeClient`, popup mode) */
  @IsString()
  @Length(10, 2048)
  code: string;
}

export class AppleNameDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  firstName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  lastName?: string;
}

export class AppleAuthDto {
  /** `authorization.id_token` from Sign in with Apple JS (popup mode) */
  @IsString()
  @Length(20, 5000)
  idToken: string;

  /** `user.name` from Apple's answer. Apple only sends it the first time someone signs in. */
  @IsOptional()
  @ValidateNested()
  @Type(() => AppleNameDto)
  name?: AppleNameDto;
}

export class TwoFactorVerifyDto {
  /** `challengeToken` from the login response */
  @IsJWT()
  challengeToken: string;

  /** 6-digit TOTP code */
  @Matches(/^\d{6}$/, { message: 'Code must be 6 digits' })
  code: string;
}

export class ForgotPasswordDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Enter a valid email address' })
  email: string;
}

export class ResetPasswordDto {
  @IsString()
  @Length(20, 200)
  token: string;

  @IsString()
  @MinLength(PASSWORD_MIN, { message: PASSWORD_MESSAGE })
  @MaxLength(128)
  newPassword: string;
}

export interface AccessTokenResponse {
  accessToken: string;
  expiresIn: number;
}

export interface AuthResponse extends AccessTokenResponse {
  user: UserView;
}

/** Login returns this instead of tokens when 2FA is on; finish with POST /auth/2fa/verify. */
export interface TwoFactorChallengeResponse {
  twoFactorRequired: true;
  challengeToken: string;
}

/**
 * Login returns this instead of tokens when the account has never confirmed its
 * email: a code was emailed; finish with POST /auth/email/verify.
 */
export interface EmailChallengeResponse {
  emailVerificationRequired: true;
  challengeToken: string;
}

export interface SignupTokenResponse {
  signupToken: string;
}
