import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ActivityService } from '../../activity/activity.service';
import { AppException } from '../../common/errors/app.exception';
import { toUserView } from '../../common/presenters/user.presenter';
import { CryptoService } from '../../crypto/crypto.service';
import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { FeatureFlagsService } from '../support/feature-flags.service';
import { LegalService } from '../support/legal.service';
import { SecurityLogService } from '../../security/security-log.service';
import { AlertsService } from '../alerts/alerts.service';
import { AppleIdentity, AppleIdentityService, appleDisplayName } from './apple-identity';
import { ClientContext, deviceOf } from './device';
import { User } from '@prisma/client';
import {
  AuthResponse,
  ConfirmSignupDto,
  EmailChallengeResponse,
  EmailCodeDto,
  ForgotPasswordDto,
  AppleAuthDto,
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
import { EMAIL_CODE_MINUTES, EmailCodeService } from './email-codes';
import { GoogleIdentity, GoogleIdentityService } from './google-identity';
import { PasswordPolicyService } from './password-policy';
import { SessionService } from './session.service';
import { consumeTotpCode } from './two-factor';

const TWO_FACTOR_CHALLENGE_TTL = 300;
/** Time to open the email and type the code when an older account signs in. */
const EMAIL_CHALLENGE_TTL = 15 * 60;
const RESET_LINK_MINUTES = 30;
/** Per account: one reset email a minute and 5 an hour, so nobody can flood an inbox. */
const RESET_EMAIL_GAP_MS = 60_000;
const RESET_EMAILS_PER_HOUR = 5;

export type LoginResult =
  | { kind: 'session'; body: AuthResponse; refreshToken: string }
  | { kind: 'challenge'; body: TwoFactorChallengeResponse | EmailChallengeResponse };

@Injectable()
export class AuthService {
  // Verified against when the email is unknown, so response time does not reveal which emails exist.
  private dummyHash?: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly sessions: SessionService,
    private readonly activity: ActivityService,
    private readonly jwt: JwtService,
    private readonly mail: MailService,
    private readonly passwordPolicy: PasswordPolicyService,
    private readonly google: GoogleIdentityService,
    private readonly emailCodes: EmailCodeService,
    private readonly security: SecurityLogService,
    private readonly flags: FeatureFlagsService,
    private readonly legal: LegalService,
    private readonly apple: AppleIdentityService,
    private readonly alerts: AlertsService,
  ) {}

  /**
   * Sign-up step 1: email a 6-digit code to the address (202). When the address
   * already has an account, its owner gets a "you already have an account" email
   * instead and no usable code exists. The response, its timing and the limits
   * are the same either way, so this can't reveal who has an account.
   */
  async startSignup(dto: StartSignupDto): Promise<void> {
    await this.flags.assertOn('patient_signup');
    const existing = await this.prisma.user.findUnique({ where: { email: dto.email }, select: { name: true } });
    const code = await this.emailCodes.issue('signup', dto.email, { decoy: !!existing });
    if (existing) await this.mail.sendAccountExists(dto.email, existing.name);
    else if (code) await this.mail.sendSignupCode(dto.email, code, EMAIL_CODE_MINUTES);
  }

  /** Sign-up step 2: the right code returns the one-time token that `register` needs. */
  async confirmSignup(dto: ConfirmSignupDto): Promise<SignupTokenResponse> {
    return { signupToken: await this.emailCodes.confirmSignup(dto.email, dto.code) };
  }

  /** Sign-up step 3. `signupToken` proves the address, so every new password account has a verified email. */
  async register(dto: RegisterDto, client: ClientContext): Promise<{ body: AuthResponse; refreshToken: string }> {
    // Fail fast on an expired confirmation; the token is spent with the account, below.
    await this.emailCodes.assertSignupToken(dto.email, dto.signupToken);
    await this.flags.assertOn('patient_signup');

    if (await this.passwordPolicy.isBreached(dto.password)) {
      throw AppException.validation({ password: 'This password is too common. Choose another.' });
    }

    const nin = dto.nin;
    const ninHash = nin ? this.crypto.blindIndex(nin) : null;
    const existing = await this.prisma.user.findFirst({
      where: { OR: [{ email: dto.email }, ...(ninHash ? [{ ninHash }] : [])] },
      select: { id: true },
    });
    if (existing) {
      throw AppException.conflict(nin ? 'An account with this email or NIN already exists.' : 'An account with this email already exists.');
    }

    const [passwordHash, karevoId] = await Promise.all([
      this.crypto.hashSecret(dto.password),
      this.uniqueKarevoId(),
    ]);
    const ninEnc = nin ? this.crypto.encrypt(nin) : null;
    const ninLast4 = nin ? nin.slice(-4) : null;

    const { user, session, refreshToken } = await this.prisma.$transaction(async (tx) => {
      await this.emailCodes.spendSignupToken(tx, dto.email, dto.signupToken);
      const user = await tx.user.create({
        data: {
          karevoId,
          name: dto.name,
          email: dto.email,
          emailVerifiedAt: new Date(),
          passwordHash,
          ninEnc,
          ninHash,
          ninLast4,
          ninStatus: nin ? 'pending' : 'not_provided',
          preferences: { create: {} },
          ...(ninEnc && ninLast4 && { linkedIds: { create: { type: 'nin', numberEnc: ninEnc, numberLast4: ninLast4 } } }),
        },
      });
      // They ticked "I agree to the Terms of Service and Privacy Policy" on the last sign-up step.
      await this.legal.acceptCurrent({ kind: 'patient', userId: user.id }, tx);
      const { session, refreshToken } = await this.sessions.create(user.id, client, tx);
      await this.activity.record(user.id, 'create', 'Account created', this.where(session), tx);
      return { user, session, refreshToken };
    });

    // NIN verification runs out of band (jobs/nin-verification.job.ts); user.ninStatus stays `pending` until then.
    // Without a NIN it is `not_provided` until KYC is added.
    const tokens = await this.sessions.issueAccessToken(user.id, session.id);
    return { body: { ...tokens, user: toUserView(user) }, refreshToken };
  }

  async login(dto: LoginDto, client: ClientContext): Promise<LoginResult> {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email } });

    if (!user) {
      await this.crypto.verifySecret(await this.getDummyHash(), dto.password);
      await this.security.record({ realm: 'patient', event: 'sign_in_failed', outcome: 'failure', email: dto.email, reason: 'unknown_account' });
      throw AppException.invalidCredentials();
    }

    const passwordOk = await this.crypto.verifySecret(user.passwordHash, dto.password);
    if (!passwordOk || user.deactivatedAt) {
      await this.activity.record(user.id, 'auth', 'Failed sign-in attempt', {
        device: deviceOf(client).deviceName,
      });
      throw AppException.invalidCredentials();
    }

    if (!user.emailVerifiedAt) return this.emailChallenge(user);
    return this.signIn(user, client, 'Signed in');
  }

  /**
   * Second step for an account made before email codes (its address was never
   * checked): the right code confirms the address once, then signs in exactly
   * as `login` would, 2FA included.
   */
  async confirmEmail(dto: EmailCodeDto, client: ClientContext): Promise<LoginResult> {
    const user = await this.userFromEmailChallenge(dto.challengeToken);
    await this.emailCodes.confirmSignin(user.email, dto.code);
    const confirmed = await this.prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
    await this.activity.record(user.id, 'auth', 'Email address confirmed');
    return this.signIn(confirmed, client, 'Signed in');
  }

  /** A new sign-in code for that step, within the per-address limits. */
  async resendEmailCode(dto: ResendEmailCodeDto): Promise<void> {
    const user = await this.userFromEmailChallenge(dto.challengeToken);
    const code = await this.emailCodes.issue('signin', user.email, { userId: user.id });
    if (code) await this.mail.sendSigninCode(user.email, user.name, code, EMAIL_CODE_MINUTES);
  }

  /**
   * Sign in or sign up with Google (popup code flow, see google-identity.ts).
   * Known Google account: signs in, with 2FA and deactivation handled as in
   * `login`. Unknown Google account with an unused email: creates the account.
   *
   * Unknown Google account whose email already has a Karevo account: refused,
   * not linked. Accounts made before email codes may not belong to whoever owns
   * that address, and linking would let that person into this one later
   * (pre-account takeover). Signing in with the password, or resetting it
   * (which proves the address), is the way in.
   */
  async loginWithGoogle(dto: GoogleAuthDto, client: ClientContext): Promise<LoginResult> {
    const google = await this.google.identityFromCode(dto.code);

    const user = await this.prisma.user.findUnique({ where: { googleSub: google.sub } });
    if (user) {
      if (user.deactivatedAt) {
        await this.security.record({ realm: 'patient', event: 'sign_in_failed', outcome: 'failure', actorId: user.id, reason: 'deactivated' });
        throw AppException.invalidCredentials();
      }
      return this.signIn(user, client, 'Signed in with Google');
    }

    const sameEmail = await this.prisma.user.findUnique({
      where: { email: google.email },
      select: { id: true, hasPassword: true, appleSub: true },
    });
    if (sameEmail) {
      await this.security.record({ realm: 'patient', event: 'sign_in_failed', outcome: 'failure', actorId: sameEmail.id, email: google.email, reason: 'google_email_has_password_account' });
      throw AppException.conflict(
        !sameEmail.hasPassword && sameEmail.appleSub
          ? 'An account with this email already exists. Continue with Apple instead.'
          : 'An account with this email already exists. Sign in with your email and password, or reset your password.',
      );
    }
    return this.createGoogleAccount(google, client);
  }

  /**
   * Sign in or sign up with Apple (D-45): `idToken` from Sign in with Apple JS,
   * checked against the nonce this browser was given. Same rules as Google: an
   * Apple ID signs in to the account it made, and an email that already has an
   * account is refused (409), never linked.
   */
  async loginWithApple(dto: AppleAuthDto, client: ClientContext, nonce: string | undefined): Promise<LoginResult> {
    const apple = await this.apple.identityFromToken(dto.idToken, nonce);

    const user = await this.prisma.user.findUnique({ where: { appleSub: apple.sub } });
    if (user) {
      if (user.deactivatedAt) {
        await this.security.record({ realm: 'patient', event: 'sign_in_failed', outcome: 'failure', actorId: user.id, reason: 'deactivated' });
        throw AppException.invalidCredentials();
      }
      return this.signIn(user, client, 'Signed in with Apple');
    }

    const sameEmail = await this.prisma.user.findUnique({ where: { email: apple.email }, select: { id: true, hasPassword: true } });
    if (sameEmail) {
      await this.security.record({ realm: 'patient', event: 'sign_in_failed', outcome: 'failure', actorId: sameEmail.id, email: apple.email, reason: 'apple_email_has_account' });
      throw AppException.conflict(
        sameEmail.hasPassword
          ? 'An account with this email already exists. Sign in with your email and password, or reset your password.'
          : 'An account with this email already exists. Continue with Google instead.',
      );
    }
    return this.createAppleAccount(apple, appleDisplayName(dto.name, apple), client);
  }

  /** Password checked (or Google verified): 2FA challenge if it is on, else a new session. */
  private async signIn(user: User, client: ClientContext, event: string): Promise<LoginResult> {
    if (user.twoFactorEnabled) {
      const challengeToken = await this.jwt.signAsync(
        { sub: user.id, typ: '2fa' },
        { expiresIn: TWO_FACTOR_CHALLENGE_TTL },
      );
      return { kind: 'challenge', body: { twoFactorRequired: true, challengeToken } };
    }

    const { session, refreshToken, newDevice } = await this.sessions.create(user.id, client);
    await this.activity.record(user.id, 'auth', event, this.where(session));
    if (newDevice) this.alerts.newSignIn(user.id, session.deviceName);
    const tokens = await this.sessions.issueAccessToken(user.id, session.id);
    return { kind: 'session', body: { ...tokens, user: toUserView(user) }, refreshToken };
  }

  /**
   * The password was right but the address was never checked: email a code and
   * answer with a challenge instead of a session. Signing in again within a
   * minute keeps the code already sent.
   */
  private async emailChallenge(user: User): Promise<LoginResult> {
    const code = await this.emailCodes.issue('signin', user.email, { userId: user.id, keepRecent: true });
    if (code) await this.mail.sendSigninCode(user.email, user.name, code, EMAIL_CODE_MINUTES);
    const challengeToken = await this.jwt.signAsync({ sub: user.id, typ: 'email' }, { expiresIn: EMAIL_CHALLENGE_TTL });
    return { kind: 'challenge', body: { emailVerificationRequired: true, challengeToken } };
  }

  private async userFromEmailChallenge(challengeToken: string): Promise<User> {
    let payload: { sub?: unknown; typ?: unknown } | undefined;
    try {
      payload = await this.jwt.verifyAsync(challengeToken);
    } catch {
      throw AppException.unauthenticated('That took too long. Please sign in again.');
    }
    if (payload?.typ !== 'email' || typeof payload.sub !== 'string') {
      throw AppException.unauthenticated('Please sign in again.');
    }
    const user = await this.prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || user.deactivatedAt) throw AppException.invalidCredentials();
    if (user.emailVerifiedAt) throw AppException.unauthenticated('Your email is already confirmed. Please sign in again.');
    return user;
  }

  private async createGoogleAccount(google: GoogleIdentity, client: ClientContext): Promise<LoginResult> {
    // Google sign-in for existing accounts keeps working; only new accounts pause.
    await this.flags.assertOn('patient_signup');
    // No password yet (hasPassword false): store the hash of a random secret nobody knows.
    // Profile settings or "Forgot password" can set a real one.
    const [passwordHash, karevoId] = await Promise.all([
      this.crypto.hashSecret(this.crypto.randomToken()),
      this.uniqueKarevoId(),
    ]);

    const { user, session, refreshToken } = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          karevoId,
          name: google.name,
          email: google.email,
          // Google checked it: identityFromCode requires email_verified.
          emailVerifiedAt: new Date(),
          googleSub: google.sub,
          passwordHash,
          hasPassword: false,
          ninStatus: 'not_provided',
          preferences: { create: {} },
        },
      });
      const { session, refreshToken } = await this.sessions.create(user.id, client, tx);
      await this.activity.record(user.id, 'create', 'Account created with Google', this.where(session), tx);
      return { user, session, refreshToken };
    });

    const tokens = await this.sessions.issueAccessToken(user.id, session.id);
    return { kind: 'session', body: { ...tokens, user: toUserView(user) }, refreshToken };
  }

  private async createAppleAccount(apple: AppleIdentity, name: string, client: ClientContext): Promise<LoginResult> {
    // Apple sign-in for existing accounts keeps working; only new accounts pause.
    await this.flags.assertOn('patient_signup');
    // Like Google: no password yet, so the hash of a random secret nobody knows.
    const [passwordHash, karevoId] = await Promise.all([
      this.crypto.hashSecret(this.crypto.randomToken()),
      this.uniqueKarevoId(),
    ]);

    const { user, session, refreshToken } = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          karevoId,
          name,
          email: apple.email,
          // Apple checked it: identityFromToken requires email_verified.
          emailVerifiedAt: new Date(),
          appleSub: apple.sub,
          passwordHash,
          hasPassword: false,
          ninStatus: 'not_provided',
          preferences: { create: {} },
        },
      });
      const { session, refreshToken } = await this.sessions.create(user.id, client, tx);
      await this.activity.record(user.id, 'create', 'Account created with Apple', this.where(session), tx);
      return { user, session, refreshToken };
    });

    const tokens = await this.sessions.issueAccessToken(user.id, session.id);
    return { kind: 'session', body: { ...tokens, user: toUserView(user) }, refreshToken };
  }

  /**
   * Second login step when 2FA is on: verify `challengeToken` (typ "2fa",
   * 5 min) and the TOTP `code` against the decrypted `twoFactorSecretEnc`,
   * then create the session exactly as `login` does. See README "2FA".
   */
  async verifyTwoFactor(
    dto: TwoFactorVerifyDto,
    client: ClientContext,
  ): Promise<{ body: AuthResponse; refreshToken: string }> {
    let payload: any;
    try {
      payload = await this.jwt.verifyAsync(dto.challengeToken);
    } catch {
      throw AppException.unauthenticated('Invalid or expired 2FA challenge token.');
    }

    if (payload?.typ !== '2fa' || !payload?.sub) {
      throw AppException.unauthenticated('Invalid 2FA challenge token.');
    }

    const userId = payload.sub as string;
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.twoFactorSecretEnc || user.deactivatedAt) {
      throw AppException.invalidCredentials();
    }

    const secret = this.crypto.decrypt(user.twoFactorSecretEnc);
    const codeOk = await consumeTotpCode(this.prisma, user, secret, dto.code);
    if (!codeOk) {
      await this.activity.record(user.id, 'auth', 'Failed 2FA sign-in attempt', {
        device: deviceOf(client).deviceName,
      });
      throw AppException.invalidCredentials();
    }

    const { session, refreshToken, newDevice } = await this.sessions.create(user.id, client);
    await this.activity.record(user.id, 'auth', 'Signed in', this.where(session));
    if (newDevice) this.alerts.newSignIn(user.id, session.deviceName);
    const tokens = await this.sessions.issueAccessToken(user.id, session.id);
    return { body: { ...tokens, user: toUserView(user) }, refreshToken };
  }

  async refresh(refreshToken: string) {
    const { session, refreshToken: next } = await this.sessions.rotate(refreshToken);
    const tokens = await this.sessions.issueAccessToken(session.userId, session.id);
    return { body: tokens, refreshToken: next };
  }

  async logout(refreshToken: string | undefined) {
    if (!refreshToken) return;
    const session = await this.sessions.revokeByToken(refreshToken);
    if (session) await this.activity.record(session.userId, 'auth', 'Signed out', this.where(session));
  }

  /**
   * Always 202, whether or not the email has an account, and the response never
   * waits for the email, so its timing can't tell either. For an active account,
   * a link is emailed in the background (see emailResetLink).
   */
  async forgotPassword(dto: ForgotPasswordDto): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email } });
    await this.security.record({
      realm: 'patient',
      event: 'password_reset_requested',
      outcome: 'success',
      actorId: user?.id,
      email: dto.email,
      reason: !user ? 'unknown_account' : user.deactivatedAt ? 'deactivated' : null,
    });
    if (!user || user.deactivatedAt) return;
    this.mail.sendInBackground('password reset', () => this.emailResetLink(user));
  }

  /**
   * Stores the SHA-256 of a random token (30 minutes; only the newest link
   * works) and emails the link: at most one a minute and 5 an hour per account.
   */
  private async emailResetLink(user: User): Promise<void> {
    const token = this.crypto.randomToken();
    const issued = await this.prisma.$transaction(async (tx) => {
      // One request at a time per account, so parallel requests can't slip past the limits.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id}::uuid FOR UPDATE`;
      const now = new Date();
      const recent = await tx.passwordResetToken.findMany({
        where: { userId: user.id, createdAt: { gt: new Date(now.getTime() - 60 * 60_000) } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const tooSoon = recent[0] && now.getTime() - recent[0].createdAt.getTime() < RESET_EMAIL_GAP_MS;
      if (tooSoon || recent.length >= RESET_EMAILS_PER_HOUR) return false;

      // Only the newest link works: requesting another one cancels the earlier ones.
      await tx.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: now } });
      await tx.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash: this.crypto.sha256(token),
          expiresAt: new Date(now.getTime() + RESET_LINK_MINUTES * 60_000),
        },
      });
      return true;
    });
    if (issued) await this.mail.sendPasswordReset(user.email, user.name, token, RESET_LINK_MINUTES, !user.hasPassword);
  }

  /**
   * Validate the token, set the new password (same rules as register), mark the
   * token used, revoke every session, and record an `auth` activity event. The
   * link reached the inbox, so the address counts as confirmed too.
   */
  async resetPassword(dto: ResetPasswordDto): Promise<void> {
    const tokenHash = this.crypto.sha256(dto.token);
    const resetToken = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: { select: { email: true, name: true, deactivatedAt: true, emailVerifiedAt: true, hasPassword: true } } },
    });

    const now = new Date();
    const invalidLink = () => AppException.validation({ token: 'Invalid or expired password reset link' });
    if (!resetToken || resetToken.usedAt || resetToken.expiresAt <= now || resetToken.user.deactivatedAt) {
      await this.security.record({ realm: 'patient', event: 'password_reset_failed', outcome: 'failure', actorId: resetToken?.userId, reason: !resetToken ? 'unknown_link' : 'used_or_expired_link' });
      throw invalidLink();
    }

    if (await this.passwordPolicy.isBreached(dto.newPassword)) {
      throw AppException.validation({ newPassword: 'This password is too common. Choose another.' });
    }

    const passwordHash = await this.crypto.hashSecret(dto.newPassword);

    await this.prisma.$transaction(async (tx) => {
      // Claim the token first; a concurrent reset with the same token gets count 0.
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id: resetToken.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (claimed.count === 0) throw invalidLink();

      await tx.user.update({
        where: { id: resetToken.userId },
        data: { passwordHash, hasPassword: true, ...(!resetToken.user.emailVerifiedAt && { emailVerifiedAt: now }) },
      });
      await tx.session.updateMany({
        where: { userId: resetToken.userId, revokedAt: null },
        data: { revokedAt: now },
      });
      await this.activity.record(resetToken.userId, 'auth', 'Password reset', {}, tx);
    });

    const { email, name, hasPassword } = resetToken.user;
    this.mail.sendInBackground('password changed', () => this.mail.sendPasswordChanged(email, name, hasPassword ? 'reset' : 'set'));
  }

  private where(session: { deviceName: string; location: string | null }) {
    return { device: session.deviceName, location: session.location };
  }

  private getDummyHash() {
    this.dummyHash ??= this.crypto.hashSecret(this.crypto.randomToken());
    return this.dummyHash;
  }

  private async uniqueKarevoId(): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = this.crypto.karevoId();
      const taken = await this.prisma.user.findUnique({ where: { karevoId: id }, select: { id: true } });
      if (!taken) return id;
    }
    throw new Error('Could not allocate a unique Karevo ID');
  }
}
