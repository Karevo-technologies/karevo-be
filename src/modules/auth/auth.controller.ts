import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { Public } from '../../common/auth/decorators';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { endsSession } from '../../common/sessions/refresh-rotation';
import { LIMITS } from '../../common/throttle/limits';
import { Env } from '../../config/env';
import { AuthService } from './auth.service';
import { deviceToken, issueAppleNonce, takeAppleNonce } from './browser-cookies';
import { ClientContext, clientContext } from './device';
import {
  AccessTokenResponse,
  AppleAuthDto,
  AuthResponse,
  ConfirmSignupDto,
  EmailChallengeResponse,
  EmailCodeDto,
  ForgotPasswordDto,
  GoogleAuthDto,
  LoginDto,
  RegisterDto,
  ResendEmailCodeDto,
  ResetPasswordDto,
  SignupTokenResponse,
  StartSignupDto,
  TwoFactorChallengeResponse,
  TwoFactorVerifyDto,
} from './dto/auth.dto';
import { clearRefreshCookie, readRefreshCookie, setRefreshCookie } from './refresh-cookie';
import { SessionService } from './session.service';

@ApiTags('Auth')
@Public()
@Controller('auth')
export class AuthController {
  private readonly cookieSecure: boolean;
  private readonly allowedOrigins: string[];

  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
    config: ConfigService<Env, true>,
  ) {
    this.cookieSecure = config.get('COOKIE_SECURE', { infer: true });
    this.allowedOrigins = config.get('CORS_ORIGINS', { infer: true });
  }

  /**
   * Sign-up step 1: emails a 6-digit code (202). Same answer whether or not the
   * address has an account; 429 when a code was sent under a minute ago or the
   * address hit its hourly or daily limit.
   */
  @Post('register/start')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle(LIMITS.emailCode)
  startSignup(@Body() dto: StartSignupDto): Promise<void> {
    return this.auth.startSignup(dto);
  }

  /** Sign-up step 2: the code from the email returns `signupToken` for step 3. */
  @Post('register/verify')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.emailCodeCheck)
  confirmSignup(@Body() dto: ConfirmSignupDto): Promise<SignupTokenResponse> {
    return this.auth.confirmSignup(dto);
  }

  /** Sign-up step 3: name, email, password and `signupToken`. */
  @Post('register')
  @Throttle(LIMITS.register)
  async register(
    @Body() dto: RegisterDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse> {
    const { body, refreshToken } = await this.auth.register(dto, this.client(req, res));
    this.setCookie(res, refreshToken);
    return body;
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.login)
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse | TwoFactorChallengeResponse | EmailChallengeResponse> {
    const result = await this.auth.login(dto, this.client(req, res));
    if (result.kind === 'session') this.setCookie(res, result.refreshToken);
    return result.body;
  }

  /**
   * After a login that answered `emailVerificationRequired` (an account that never
   * confirmed its email): the emailed code. Then the same answers as `login`.
   */
  @Post('email/verify')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.emailCodeCheck)
  async confirmEmail(
    @Body() dto: EmailCodeDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse | TwoFactorChallengeResponse | EmailChallengeResponse> {
    const result = await this.auth.confirmEmail(dto, this.client(req, res));
    if (result.kind === 'session') this.setCookie(res, result.refreshToken);
    return result.body;
  }

  @Post('email/resend')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle(LIMITS.emailCode)
  resendEmailCode(@Body() dto: ResendEmailCodeDto): Promise<void> {
    return this.auth.resendEmailCode(dto);
  }

  /**
   * Sign in or sign up with Google: `code` comes from the Google Identity
   * Services popup. Same responses as `login` (session, or 2FA challenge);
   * 409 when the email already has a password account; 503 when Google
   * sign-in is not configured. Origin-checked like refresh: Google's popup
   * code flow needs CSRF protection, and only our dashboards should call it.
   */
  @Post('google')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.google)
  async google(
    @Body() dto: GoogleAuthDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse | TwoFactorChallengeResponse | EmailChallengeResponse> {
    this.assertTrustedOrigin(req);
    const result = await this.auth.loginWithGoogle(dto, this.client(req, res));
    if (result.kind === 'session') this.setCookie(res, result.refreshToken);
    return result.body;
  }

  /**
   * A nonce for Sign in with Apple's popup, also kept in a 10-minute httpOnly
   * cookie. Apple copies it into the ID token; POST /auth/apple (and confirming a
   * change on an account made with Apple, under /me) checks the two match and
   * spends it, so a token can't be replayed from another browser.
   */
  @Get('apple/nonce')
  @Throttle(LIMITS.apple)
  appleNonce(@Res({ passthrough: true }) res: Response): { nonce: string } {
    return { nonce: issueAppleNonce(res, this.cookieSecure) };
  }

  /**
   * Sign in or sign up with Apple: `idToken` from the Sign in with Apple JS
   * popup, and `name` the first time (Apple only gives it then). Same answers as
   * `google`; 503 when Apple sign-in is not configured.
   */
  @Post('apple')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.apple)
  async apple(
    @Body() dto: AppleAuthDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse | TwoFactorChallengeResponse | EmailChallengeResponse> {
    this.assertTrustedOrigin(req);
    const nonce = takeAppleNonce(req, res, this.cookieSecure);
    const result = await this.auth.loginWithApple(dto, this.client(req, res), nonce);
    if (result.kind === 'session') this.setCookie(res, result.refreshToken);
    return result.body;
  }

  @Post('2fa/verify')
  @HttpCode(HttpStatus.OK)
  @Throttle(LIMITS.login)
  async verifyTwoFactor(
    @Body() dto: TwoFactorVerifyDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse> {
    const { body, refreshToken } = await this.auth.verifyTwoFactor(dto, this.client(req, res));
    this.setCookie(res, refreshToken);
    return body;
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<AccessTokenResponse> {
    this.assertTrustedOrigin(req);
    const token = readRefreshCookie(req);
    if (!token) throw AppException.unauthenticated();
    try {
      const { body, refreshToken } = await this.auth.refresh(token);
      this.setCookie(res, refreshToken);
      return body;
    } catch (err) {
      if (endsSession(err)) clearRefreshCookie(res, this.cookieSecure);
      throw err;
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    this.assertTrustedOrigin(req);
    await this.auth.logout(readRefreshCookie(req));
    clearRefreshCookie(res, this.cookieSecure);
  }

  @Post('password/forgot')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle(LIMITS.passwordReset)
  forgotPassword(@Body() dto: ForgotPasswordDto): Promise<void> {
    return this.auth.forgotPassword(dto);
  }

  @Post('password/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle(LIMITS.passwordReset)
  resetPassword(@Body() dto: ResetPasswordDto): Promise<void> {
    return this.auth.resetPassword(dto);
  }

  /** The request's client context, with this browser's device cookie (set now if it has none). */
  private client(req: Request, res: Response): ClientContext {
    return { ...clientContext(req), deviceToken: deviceToken(req, res, this.cookieSecure) };
  }

  private setCookie(res: Response, refreshToken: string) {
    setRefreshCookie(res, refreshToken, this.cookieSecure, this.sessions.refreshTtlInDays);
  }

  /**
   * CSRF defence for the cookie-authenticated endpoints, on top of
   * SameSite=Strict: a browser request from another origin is refused.
   */
  private assertTrustedOrigin(req: Request) {
    const origin = req.get('origin');
    if (origin && !this.allowedOrigins.includes(origin)) {
      throw new AppException(HttpStatus.FORBIDDEN, ErrorCode.FORBIDDEN, 'Request origin not allowed.');
    }
  }
}
