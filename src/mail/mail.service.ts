import { HttpStatus, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppException } from '../common/errors/app.exception';
import { ErrorCode } from '../common/errors/error-codes';
import { Env } from '../config/env';
import * as mails from './templates';
import { OrgReviewOutcome, OutgoingMail, PasswordChange } from './templates';

/** "on 23 Dec 2026 at 10:45 (Nigeria time)": Karevo's people are in Nigeria (WAT, no daylight saving). */
function nigeriaTime(at: Date): string {
  const day = at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos' });
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' });
  return `on ${day} at ${time} (Nigeria time)`;
}

export interface SendOrgInviteOptions {
  to: string;
  name: string;
  orgName: string;
  inviteUrl: string;
}

const ORG_ACCOUNT = 'Karevo organisation account';
const RESEND_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 10_000;

/**
 * Every email Karevo sends (docs/DECISIONS.md, D-33).
 *
 * MAIL_TRANSPORT=resend sends through the Resend API. MAIL_TRANSPORT=console,
 * for development, writes each email to the log instead, codes and links
 * included; production refuses to start with it (config/env.ts). Outside
 * console mode nothing here logs a code, a link or an address.
 */
@Injectable()
export class MailService implements OnModuleInit {
  private readonly logger = new Logger(MailService.name);
  private readonly transport: Env['MAIL_TRANSPORT'];
  private readonly apiKey?: string;
  private readonly from?: string;
  private readonly replyTo?: string;
  private readonly appUrl: string;
  private readonly orgUrl: string;
  private readonly adminUrl: string;

  constructor(config: ConfigService<Env, true>) {
    this.transport = config.get('MAIL_TRANSPORT', { infer: true });
    this.apiKey = config.get('RESEND_API_KEY', { infer: true });
    this.from = config.get('MAIL_FROM', { infer: true });
    this.replyTo = config.get('MAIL_REPLY_TO', { infer: true });
    this.appUrl = config.get('USER_DASHBOARD_URL', { infer: true }).replace(/\/+$/, '');
    this.orgUrl = config.get('ORG_DASHBOARD_URL', { infer: true }).replace(/\/+$/, '');
    this.adminUrl = config.get('ADMIN_DASHBOARD_URL', { infer: true }).replace(/\/+$/, '');
  }

  onModuleInit() {
    if (this.transport === 'console') {
      this.logger.warn('MAIL_TRANSPORT=console: emails are written to this log, codes and links included. Development only.');
    }
  }

  sendSignupCode(to: string, code: string, minutes: number) {
    return this.send(mails.signupCode(to, code, minutes));
  }

  sendSigninCode(to: string, name: string, code: string, minutes: number) {
    return this.send(mails.signinCode(to, name, code, minutes, this.link('/forgot-password')));
  }

  /** Someone tried to sign up with an address that already has an account. */
  sendAccountExists(to: string, name: string) {
    return this.send(mails.accountExists(to, name, this.link('/login'), this.link('/forgot-password')));
  }

  /** `setPassword`: the account was made with Google and has no password yet. */
  sendPasswordReset(to: string, name: string, token: string, minutes: number, setPassword: boolean) {
    // After "#": browsers never send that part to a server, so the token stays out of access logs and Referer headers.
    const url = this.link(`/reset-password#token=${encodeURIComponent(token)}`);
    return this.send(mails.passwordReset(to, name, url, minutes, setPassword));
  }

  sendPasswordChanged(to: string, name: string, how: PasswordChange) {
    return this.send(mails.passwordChanged(to, name, how, this.link('/forgot-password')));
  }

  /** A link for organisation staff to choose a new password. */
  sendOrgPasswordReset(to: string, name: string, token: string, minutes: number) {
    const url = `${this.orgUrl}/auth/reset-password#token=${encodeURIComponent(token)}`;
    return this.send(mails.passwordReset(to, name, url, minutes, false, ORG_ACCOUNT));
  }

  sendOrgPasswordChanged(to: string, name: string) {
    return this.send(mails.passwordChanged(to, name, 'reset', `${this.orgUrl}/auth/forgot-password`, ORG_ACCOUNT));
  }

  sendOrgBackupCodeUsed(to: string, name: string, left: number) {
    return this.send(mails.orgBackupCodeUsed(to, name, left, `${this.orgUrl}/dashboards/organization/security`, `${this.orgUrl}/auth/forgot-password`));
  }

  sendOrgInvite(opts: SendOrgInviteOptions) {
    return this.send(mails.orgInvite(opts.to, opts.name, opts.orgName, opts.inviteUrl));
  }

  /** An organisation asked to see a patient's records: links to Consents. */
  sendRecordRequest(to: string, name: string, orgName: string) {
    return this.send(mails.recordRequest(to, name, orgName, this.link('/dashboard/consents')));
  }

  /** A sign-in from a browser the account hadn't used: links to the devices list. */
  sendNewSignIn(to: string, name: string, device: string, at: Date) {
    return this.send(mails.newSignIn(to, name, device, nigeriaTime(at), this.link('/dashboard/settings?devices=1')));
  }

  /** Tells a requester Karevo support replied, with a link to the app's support page (never the reply itself). */
  sendSupportReply(to: string, name: string, ref: number, app: 'patient' | 'org') {
    const url = app === 'patient' ? this.link('/dashboard/settings/support') : `${this.orgUrl}/dashboards/organization/support`;
    return this.send(mails.supportReply(to, name, ref, url));
  }

  /** The invite link for a new Karevo admin (D-26: it goes only to their inbox). */
  sendAdminInvite(to: string, name: string, token: string) {
    const url = `${this.adminUrl}/auth/accept-invite?token=${encodeURIComponent(token)}`;
    return this.send(mails.adminInvite(to, name, url));
  }

  /** Someone tried to register an organisation with an address that already has an organisation account. */
  sendOrgAccountExists(to: string, name: string) {
    return this.send(mails.orgAccountExists(to, name, `${this.orgUrl}/auth/login`));
  }

  sendOrgReview(to: string, name: string, orgName: string, outcome: OrgReviewOutcome, message?: string) {
    return this.send(mails.orgReview(to, name, orgName, outcome, `${this.orgUrl}/auth/login`, message));
  }

  /**
   * Runs `send` without the caller waiting for it or failing with it; a failure
   * is logged. For responses that must not depend on the email (so their timing
   * can't reveal whether an account exists) and for courtesy notices.
   */
  sendInBackground(what: string, send: () => Promise<unknown>): void {
    Promise.resolve()
      .then(send)
      .catch((err: unknown) => {
        // A failed send was logged already in send().
        if (!(err instanceof AppException)) this.logger.error(`Could not send the ${what} email: ${(err as Error).message}`);
      });
  }

  private link(path: string): string {
    return `${this.appUrl}${path}`;
  }

  private async send(mail: OutgoingMail): Promise<void> {
    if (this.transport === 'console') {
      this.logger.log(`Email not sent (MAIL_TRANSPORT=console)\nTo: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n`);
      return;
    }

    try {
      const res = await fetch(RESEND_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json', 'User-Agent': 'karevo-be' },
        body: JSON.stringify({
          from: this.from,
          to: [mail.to],
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
          ...(this.replyTo && { reply_to: this.replyTo }),
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!res.ok) {
        // Resend's error names the problem (bad key, unverified domain); it never repeats the email itself.
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        throw new Error(`Resend answered HTTP ${res.status} ${detail}`);
      }
    } catch (err) {
      this.logger.error(`Email "${mail.subject}" not sent: ${(err as Error).message}`);
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.EMAIL_NOT_SENT,
        "We couldn't send the email just now. Please try again in a minute.",
      );
    }
  }
}
