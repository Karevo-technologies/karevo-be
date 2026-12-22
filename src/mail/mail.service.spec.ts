import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppException } from '../common/errors/app.exception';
import { ErrorCode } from '../common/errors/error-codes';
import { MailService } from './mail.service';
import * as mails from './templates';

const resendConfig = {
  MAIL_TRANSPORT: 'resend',
  RESEND_API_KEY: 're_test_key',
  MAIL_FROM: 'Karevo <no-reply@karevo.app>',
  MAIL_REPLY_TO: 'support@karevo.app',
  USER_DASHBOARD_URL: 'https://dashboard.karevo.app/',
  ORG_DASHBOARD_URL: 'https://org.karevo.test',
  ADMIN_DASHBOARD_URL: 'https://admin.karevo.test/',
};

const service = (over: Record<string, unknown> = {}) => new MailService(new ConfigService({ ...resendConfig, ...over }) as never);

describe('MailService', () => {
  let fetchMock: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('in console mode writes the email to the log and sends nothing', async () => {
    await service({ MAIL_TRANSPORT: 'console' }).sendSignupCode('ada@example.com', '482913', 10);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logSpy.mock.calls[0][0]).toContain('482913');
  });

  it('sends through Resend with the key, sender, reply-to and both bodies', async () => {
    fetchMock.mockResolvedValue(new Response('{"id":"email-1"}', { status: 200 }));

    await service().sendSignupCode('ada@example.com', '482913', 10);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.headers.Authorization).toBe('Bearer re_test_key');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      from: 'Karevo <no-reply@karevo.app>',
      to: ['ada@example.com'],
      reply_to: 'support@karevo.app',
      subject: 'Your Karevo sign-up code',
    });
    expect(body.text).toContain('482913');
    expect(body.html).toContain('482913');
    // Nothing about the email is logged when it is really sent.
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('escapes what a reviewer and an organisation typed', () => {
    const mail = mails.orgReview('ada@example.com', 'Ada', '<b>Clinic</b>', 'changes', 'https://org.karevo.test', 'Fix <a href="x">this</a>\nplease');
    expect(mail.html).not.toMatch(/<b>Clinic|<a href="x">/);
    expect(mail.html).toContain('please');
    expect(mail.text).toContain('Fix <a href="x">this</a>\nplease');
  });

  it('puts the reset token after "#" so it never reaches a server log', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));

    await service().sendPasswordReset('ada@example.com', 'Ada', 'tok-123_abc', 30, false);

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.text).toContain('https://dashboard.karevo.app/reset-password#token=tok-123_abc');
    expect(body.subject).toBe('Reset your Karevo password');
  });

  it('turns a Resend refusal into a 503 the client can retry, logging no code', async () => {
    fetchMock.mockResolvedValue(new Response('{"message":"The karevo.app domain is not verified"}', { status: 403 }));

    const err = await service()
      .sendSignupCode('ada@example.com', '482913', 10)
      .catch((e) => e);

    expect(err).toBeInstanceOf(AppException);
    expect(err.getStatus()).toBe(503);
    expect(err.code).toBe(ErrorCode.EMAIL_NOT_SENT);
    const logged = errorSpy.mock.calls.flat().join(' ');
    expect(logged).toContain('domain is not verified');
    expect(logged).not.toContain('482913');
    expect(logged).not.toContain('ada@example.com');
  });

  it('runs background sends without throwing at the caller', async () => {
    const mail = service();
    const failing = jest.fn(async () => {
      throw new Error('database down');
    });
    mail.sendInBackground('test', failing);
    await new Promise((resolve) => setImmediate(resolve));
    expect(failing).toHaveBeenCalled();
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('database down');
  });
});

describe('email templates', () => {
  it('keeps codes out of subjects and preview text', () => {
    const signup = mails.signupCode('ada@example.com', '482913', 10);
    const signin = mails.signinCode('ada@example.com', 'Ada', '482913', 10, 'https://dashboard.karevo.app/forgot-password');
    for (const mail of [signup, signin]) {
      expect(mail.subject).not.toContain('482913');
      const preview = mail.html.match(/<div style="display:none[^>]*>(.*?)<\/div>/)?.[1] ?? '';
      expect(preview).not.toContain('482913');
    }
  });

  it('escapes names and organisation names in the HTML', () => {
    const exists = mails.accountExists('a@example.com', '<img src=x onerror=alert(1)> Eve', 'https://x/login', 'https://x/forgot');
    expect(exists.html).not.toContain('<img');
    expect(exists.html).toContain('&lt;img');

    const invite = mails.orgInvite('a@example.com', 'Bola', 'Clinic <b>"One"</b>\r\nBcc: x@evil.test', 'https://org.karevo.app/auth/accept-invite?token=t');
    expect(invite.html).not.toContain('<b>');
    expect(invite.subject).not.toMatch(/[\r\n]/);
  });

  it('emails a new admin a link to the super admin dashboard', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('{"id":"email-1"}', { status: 200 }));
    await service().sendAdminInvite('ada@example.com', 'Ada', 'tok/en+1');
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(body.to).toEqual(['ada@example.com']);
    expect(body.subject).toBe("You're invited to the Karevo admin team");
    expect(body.text).toContain('https://admin.karevo.test/auth/accept-invite?token=tok%2Fen%2B1');
    expect(body.text).toContain('authenticator app');
    fetchMock.mockRestore();
  });

  it('offers a Google account a link to set its first password', () => {
    const mail = mails.passwordReset('ada@example.com', 'Ada', 'https://x/reset#token=t', 30, true);
    expect(mail.subject).toBe('Set a password for your Karevo account');
    expect(mail.text).toContain('You sign in to Karevo with Google');
  });
});
