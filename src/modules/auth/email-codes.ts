import { HttpStatus, Injectable } from '@nestjs/common';
import { EmailCodePurpose, Prisma } from '@prisma/client';
import { randomInt } from 'crypto';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { CryptoService } from '../../crypto/crypto.service';
import { SecurityLogService } from '../../security/security-log.service';
import { PrismaService } from '../../prisma/prisma.service';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long an emailed code works. */
export const EMAIL_CODE_MINUTES = 10;
/** Guesses allowed per code, right or wrong. */
export const EMAIL_CODE_GUESSES = 5;
/** Per address and purpose: a new code at most once a minute, 5 an hour and 10 a day. */
const MIN_GAP = MINUTE;
const PER_HOUR = 5;
const PER_DAY = 10;
/**
 * Sign-up codes go to addresses nobody has proved yet, so they also have one
 * limit for everyone: the route limits can't tell people apart by IP (D-09),
 * and this stops one script from mailing thousands of strangers through us.
 * Set well above a busy hour of real sign-ups. Decoys (addresses that already
 * have an account) count too, so the limit reveals nothing about accounts.
 */
export const SIGNUP_CODES_PER_HOUR = 500;
/** Time to finish the sign-up form after entering the right code. */
const SIGNUP_TOKEN_MINUTES = 30;

/** Codes that prove an address before an account exists. Patients' and organisations' sign-ups never share codes. */
export type SignupPurpose = Extract<EmailCodePurpose, 'signup' | 'org_signup'>;

type Db = PrismaService | Prisma.TransactionClient;

/**
 * 6-digit codes that prove someone can read an inbox (docs/DECISIONS.md, D-32).
 *
 * Only an HMAC of each code is stored, keyed with BLIND_INDEX_KEY and bound to
 * its purpose and address, so the database alone doesn't reveal live codes. A
 * code works for 10 minutes and allows 5 guesses; asking for a new one cancels
 * the old one. The per-address sending limits come on top of the route limits
 * (D-09), so nobody can flood an inbox or keep guessing with fresh codes: 5
 * guesses on each of at most 10 codes a day is 50 guesses out of a million.
 */
@Injectable()
export class EmailCodeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly security: SecurityLogService,
  ) {}

  /**
   * Starts a new code for this address and returns it for emailing, or null
   * when there is nothing to send:
   * - `decoy`: the address already has an account (sign-up). Store a row no
   *   code can match, so limits and responses match those of a new address.
   * - `keepRecent`: a code sent under a minute ago is still live (signing in
   *   twice in a row); keep it rather than refusing.
   * Otherwise a code sent under a minute ago, or going over the hourly or
   * daily limit, is refused with 429.
   */
  async issue(
    purpose: EmailCodePurpose,
    email: string,
    opts: { userId?: string; decoy?: boolean; keepRecent?: boolean } = {},
  ): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      // One request at a time per address, so parallel requests can't slip past the limits.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`email-code:${purpose}:${email}`}, 0))`;
      const now = new Date();

      const recent = await tx.emailCode.findMany({
        where: { purpose, email, createdAt: { gt: new Date(now.getTime() - DAY) } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, expiresAt: true, verifiedAt: true, usedAt: true },
      });
      const latest = recent[0];
      const wait = latest ? MIN_GAP - (now.getTime() - latest.createdAt.getTime()) : 0;
      if (latest && wait > 0) {
        const live = !latest.usedAt && !latest.verifiedAt && latest.expiresAt > now;
        if (opts.keepRecent && live) return null;
        throw rateLimited(`We just sent a code. You can ask for another in ${Math.ceil(wait / 1000)} seconds.`);
      }
      const lastHour = recent.filter((r) => now.getTime() - r.createdAt.getTime() < HOUR).length;
      if (recent.length >= PER_DAY) throw rateLimited('Too many codes for this email address today. Try again tomorrow.');
      if (lastHour >= PER_HOUR) throw rateLimited('Too many codes for this email address. Try again in an hour.');
      if (purpose !== 'signin') {
        const everyone = await tx.emailCode.count({ where: { purpose: { not: 'signin' }, createdAt: { gt: new Date(now.getTime() - HOUR) } } });
        if (everyone >= SIGNUP_CODES_PER_HOUR) {
          throw rateLimited("We're sending a lot of sign-up codes right now. Please try again in a few minutes.");
        }
      }

      await tx.emailCode.updateMany({ where: { purpose, email, usedAt: null }, data: { usedAt: now } });
      const code = opts.decoy ? null : randomInt(0, 1_000_000).toString().padStart(6, '0');
      await tx.emailCode.create({
        data: {
          purpose,
          email,
          userId: opts.userId ?? null,
          // A decoy holds a random token: the wrong length to ever equal a code's HMAC.
          codeHash: code ? this.hash(purpose, email, code) : this.crypto.randomToken(),
          expiresAt: new Date(now.getTime() + EMAIL_CODE_MINUTES * MINUTE),
        },
      });
      return code;
    });
  }

  /** Checks a sign-up code. The right one returns a one-time token for POST /auth/register. */
  async confirmSignup(email: string, code: string, purpose: SignupPurpose = 'signup'): Promise<string> {
    const token = this.crypto.randomToken();
    await this.check(purpose, email, code, (now) => ({
      verifiedAt: now,
      tokenHash: this.crypto.sha256(token),
      expiresAt: new Date(now.getTime() + SIGNUP_TOKEN_MINUTES * MINUTE),
    }));
    return token;
  }

  /** Checks a sign-in code (an older account confirming its address). The right one is used up. */
  async confirmSignin(email: string, code: string): Promise<void> {
    await this.check('signin', email, code, (now) => ({ verifiedAt: now, usedAt: now }));
  }

  /** Throws unless `token` came from confirmSignup for this address and is unspent and in date. Changes nothing. */
  async assertSignupToken(email: string, token: string, purpose: SignupPurpose = 'signup'): Promise<void> {
    const found = await this.prisma.emailCode.findFirst({
      where: this.signupTokenWhere(purpose, email, token, new Date()),
      select: { id: true },
    });
    if (!found) throw signupTokenInvalid();
  }

  /** Spends the sign-up token, inside the transaction that creates the account. */
  async spendSignupToken(tx: Db, email: string, token: string, purpose: SignupPurpose = 'signup'): Promise<void> {
    const now = new Date();
    const spent = await tx.emailCode.updateMany({ where: this.signupTokenWhere(purpose, email, token, now), data: { usedAt: now } });
    if (spent.count === 0) throw signupTokenInvalid();
  }

  private signupTokenWhere(purpose: SignupPurpose, email: string, token: string, now: Date): Prisma.EmailCodeWhereInput {
    return {
      purpose,
      email,
      tokenHash: this.crypto.sha256(token),
      verifiedAt: { not: null },
      usedAt: null,
      expiresAt: { gt: now },
    };
  }

  private async check(
    purpose: EmailCodePurpose,
    email: string,
    code: string,
    onRight: (now: Date) => Prisma.EmailCodeUpdateManyMutationInput,
  ): Promise<void> {
    const now = new Date();
    const row = await this.prisma.emailCode.findFirst({
      where: { purpose, email, verifiedAt: null, usedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
    });
    if (!row) throw codeExpired();

    // Count the guess before comparing, in the database, so parallel guesses can't go over the limit.
    const counted = await this.prisma.emailCode.updateMany({
      where: { id: row.id, verifiedAt: null, usedAt: null, attempts: { lt: EMAIL_CODE_GUESSES } },
      data: { attempts: { increment: 1 } },
    });
    if (counted.count === 0) throw codeExpired();

    if (!this.crypto.safeEqual(row.codeHash, this.hash(purpose, email, code))) {
      const left = EMAIL_CODE_GUESSES - (row.attempts + 1);
      await this.security.record({
        realm: purpose === 'org_signup' ? 'org' : 'patient',
        event: 'email_code_failed',
        outcome: left > 0 ? 'failure' : 'blocked',
        actorId: row.userId,
        email,
        reason: left > 0 ? purpose : `${purpose}:out_of_guesses`,
      });
      if (left > 0) {
        throw AppException.validation({ code: `That code isn't right. ${left} ${left === 1 ? 'try' : 'tries'} left.` });
      }
      await this.prisma.emailCode.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: now } });
      throw AppException.validation({ code: 'Too many wrong codes. Ask for a new one.' });
    }

    // The right code: claim it once, even if it arrives twice at the same moment.
    const claimed = await this.prisma.emailCode.updateMany({
      where: { id: row.id, verifiedAt: null, usedAt: null },
      data: onRight(now),
    });
    if (claimed.count === 0) throw codeExpired();
  }

  private hash(purpose: EmailCodePurpose, email: string, code: string): string {
    return this.crypto.blindIndex(`email-code:${purpose}:${email}:${code}`);
  }
}

function rateLimited(message: string) {
  return new AppException(HttpStatus.TOO_MANY_REQUESTS, ErrorCode.RATE_LIMITED, message);
}

function codeExpired() {
  return AppException.validation({ code: 'This code has expired. Ask for a new one.' });
}

function signupTokenInvalid() {
  return AppException.validation({ signupToken: 'Your email confirmation has expired. Please confirm your email again.' });
}
