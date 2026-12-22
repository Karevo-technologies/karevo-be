import { randomBytes } from 'crypto';
import { validateEnv } from './env';

const key = () => randomBytes(32).toString('base64');

const production = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://karevo:secret@db.example.com:5432/karevo',
  CORS_ORIGINS: 'https://dashboard.karevo.app',
  JWT_ACCESS_SECRET: 'a'.repeat(48),
  JWT_ADMIN_SECRET: 'b'.repeat(48),
  DATA_ENCRYPTION_KEY: key(),
  BLIND_INDEX_KEY: key(),
  NIN_PROVIDER: 'manual',
  MAIL_TRANSPORT: 'resend',
  RESEND_API_KEY: 're_live_key',
  MAIL_FROM: 'Karevo <no-reply@karevo.app>',
  USER_DASHBOARD_URL: 'https://dashboard.karevo.app',
  ADMIN_DASHBOARD_URL: 'https://admin.karevo.app',
};

describe('validateEnv: email settings', () => {
  it('accepts a complete production setup', () => {
    expect(validateEnv(production).MAIL_TRANSPORT).toBe('resend');
  });

  it('refuses console email in production, where it would log codes', () => {
    expect(() => validateEnv({ ...production, MAIL_TRANSPORT: 'console' })).toThrow(/not allowed in production/);
  });

  it('refuses production with the email transport left unset, which means console', () => {
    const { MAIL_TRANSPORT: _unset, ...rest } = production;
    void _unset;
    expect(() => validateEnv(rest)).toThrow(/MAIL_TRANSPORT=console is not allowed/);
  });

  it('needs the Resend key and sender for Resend', () => {
    expect(() => validateEnv({ ...production, RESEND_API_KEY: '' })).toThrow(/needs RESEND_API_KEY and MAIL_FROM/);
    expect(() => validateEnv({ ...production, MAIL_FROM: '' })).toThrow(/needs RESEND_API_KEY and MAIL_FROM/);
  });

  it('needs the https address of the super admin dashboard in production, for admin invite links', () => {
    expect(() => validateEnv({ ...production, ADMIN_DASHBOARD_URL: undefined })).toThrow(/ADMIN_DASHBOARD_URL/);
    expect(() => validateEnv({ ...production, ADMIN_DASHBOARD_URL: 'http://admin.karevo.app' })).toThrow(/ADMIN_DASHBOARD_URL/);
  });

  it('needs the https address of the users dashboard in production, for emailed links', () => {
    expect(() => validateEnv({ ...production, USER_DASHBOARD_URL: 'http://localhost:5173' })).toThrow(/USER_DASHBOARD_URL/);
  });

  it('defaults to console email in development', () => {
    const env = validateEnv({ ...production, NODE_ENV: 'development', NIN_PROVIDER: 'stub', MAIL_TRANSPORT: undefined, USER_DASHBOARD_URL: undefined });
    expect(env.MAIL_TRANSPORT).toBe('console');
    expect(env.USER_DASHBOARD_URL).toBe('http://localhost:5173');
  });
});
