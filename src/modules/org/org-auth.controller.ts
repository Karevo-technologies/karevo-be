import { Body, Controller, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { Public } from '../../common/auth/decorators';
import { UseRealm } from '../../common/auth/realm';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import {
  clearRealmCookie,
  isTrustedOrigin,
  ORG_COOKIE,
  readRealmCookie,
  setRealmCookie,
} from '../../common/sessions/realm-cookie';
import { endsSession } from '../../common/sessions/refresh-rotation';
import { LIMITS } from '../../common/throttle/limits';
import { Env } from '../../config/env';
import { clientContext } from '../auth/device';
import {
  AcceptInviteDto,
  ConfirmOrgSignupDto,
  ForgotOrgPasswordDto,
  OrgAuthResponse,
  OrgLoginDto,
  OrgSignupTokenResponse,
  OrgTwoFactorChallengeResponse,
  OrgTwoFactorVerifyDto,
  RegisterOrgDto,
  ResetOrgPasswordDto,
  StartOrgSignupDto,
} from './dto/org.dto';
import { ORG_SESSION } from './org-context';
import { OrgAuthService } from './org-auth.service';

@ApiTags('Org · Auth')
@UseRealm('org')
@Public()
@Controller('org/auth')
export class OrgAuthController {
  private readonly cookieSecure: boolean;
  private readonly allowedOrigins: string[];

  constructor(
    private readonly auth: OrgAuthService,
    config: ConfigService<Env, true>,
  ) {
    this.cookieSecure = config.get('COOKIE_SECURE', { infer: true });
    this.allowedOrigins = config.get('CORS_ORIGINS', { infer: true });
  }

  /** Always 202 with no body, whether or not the address is in use (D-32, D-36). */
  @Post('register/start')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle(LIMITS.emailCode)
  startSignup(@Body() dto: StartOrgSignupDto): Promise<void> {
    return this.auth.startSignup(dto);
  }

  @Post('register/verify')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.emailCodeCheck)
  confirmSignup(@Body() dto: ConfirmOrgSignupDto): Promise<OrgSignupTokenResponse> {
    return this.auth.confirmSignup(dto);
  }

  @Post('register')
  @Throttle(LIMITS.register)
  async register(
    @Body() dto: RegisterOrgDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OrgAuthResponse> {
    const { body, refreshToken } = await this.auth.register(dto, clientContext(req));
    setRealmCookie(res, ORG_COOKIE, refreshToken, this.cookieSecure, ORG_SESSION.refreshTtlMs);
    return body;
  }

  @Post('invite/accept')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.register)
  async acceptInvite(
    @Body() dto: AcceptInviteDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OrgAuthResponse> {
    const { body, refreshToken } = await this.auth.acceptInvite(dto, clientContext(req));
    setRealmCookie(res, ORG_COOKIE, refreshToken, this.cookieSecure, ORG_SESSION.refreshTtlMs);
    return body;
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.login)
  async login(
    @Body() dto: OrgLoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OrgAuthResponse | OrgTwoFactorChallengeResponse> {
    const { body, refreshToken } = await this.auth.login(dto, clientContext(req));
    // With two-factor on there is no session yet, only a challenge for /2fa/verify.
    if (refreshToken) setRealmCookie(res, ORG_COOKIE, refreshToken, this.cookieSecure, ORG_SESSION.refreshTtlMs);
    return body;
  }

  @Post('2fa/verify')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.login)
  async verifyTwoFactor(
    @Body() dto: OrgTwoFactorVerifyDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OrgAuthResponse> {
    const { body, refreshToken } = await this.auth.verifyTwoFactor(dto, clientContext(req));
    setRealmCookie(res, ORG_COOKIE, refreshToken, this.cookieSecure, ORG_SESSION.refreshTtlMs);
    return body;
  }

  /** Always 202 with no body, whether or not the address has an account (D-37). */
  @Post('password/forgot')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle(LIMITS.passwordReset)
  forgotPassword(@Body() dto: ForgotOrgPasswordDto): Promise<void> {
    return this.auth.forgotPassword(dto);
  }

  @Post('password/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle(LIMITS.passwordReset)
  resetPassword(@Body() dto: ResetOrgPasswordDto): Promise<void> {
    return this.auth.resetPassword(dto);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    this.assertTrustedOrigin(req);
    const token = readRealmCookie(req, ORG_COOKIE);
    if (!token) throw AppException.unauthenticated();
    try {
      const { body, refreshToken } = await this.auth.refresh(token);
      setRealmCookie(res, ORG_COOKIE, refreshToken, this.cookieSecure, ORG_SESSION.refreshTtlMs);
      return body;
    } catch (err) {
      if (endsSession(err)) clearRealmCookie(res, ORG_COOKIE, this.cookieSecure);
      throw err;
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    this.assertTrustedOrigin(req);
    await this.auth.logout(readRealmCookie(req, ORG_COOKIE));
    clearRealmCookie(res, ORG_COOKIE, this.cookieSecure);
  }

  private assertTrustedOrigin(req: Request) {
    if (!isTrustedOrigin(req, this.allowedOrigins)) {
      throw new AppException(HttpStatus.FORBIDDEN, ErrorCode.FORBIDDEN, 'Request origin not allowed.');
    }
  }
}
