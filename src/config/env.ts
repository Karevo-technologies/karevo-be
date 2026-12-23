import { z } from 'zod';

const base64Key = (name: string) =>
  z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, {
      message: `${name} must be 32 bytes, base64-encoded`,
    });

const boolish = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

/** Optional text: empty counts as unset. */
const optionalText = z.string().trim().optional().transform((v) => v || undefined);

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  CORS_ORIGINS: z
    .string()
    .min(1)
    .transform((v) => v.split(',').map((o) => o.trim()).filter(Boolean)),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TTL_DAYS: z.coerce.number().int().positive().default(30),
  COOKIE_SECURE: boolish.default('true'),
  DATA_ENCRYPTION_KEY: base64Key('DATA_ENCRYPTION_KEY'),
  BLIND_INDEX_KEY: base64Key('BLIND_INDEX_KEY'),
  /** Signs admin tokens. Must differ from JWT_ACCESS_SECRET, so the realms never share a token namespace. */
  JWT_ADMIN_SECRET: z.string().min(32),
  /** Base URL of the organisation dashboard, used to build invite links. */
  ORG_DASHBOARD_URL: z.string().url().default('http://localhost:3000'),
  /** Base URL of the super admin dashboard, used in Karevo admin invite links. Must be https in production. */
  ADMIN_DASHBOARD_URL: z.string().url().default('http://localhost:3001'),
  /** Base URL of the users dashboard, used in emailed links (password reset, sign in). */
  USER_DASHBOARD_URL: z.string().url().default('http://localhost:5173'),
  /**
   * How emails go out (sign-up and sign-in codes, password reset links, invites).
   * console: written to the API log, codes and links included. Development only.
   * resend: the Resend API; needs RESEND_API_KEY and MAIL_FROM.
   */
  MAIL_TRANSPORT: z.enum(['console', 'resend']).default('console'),
  RESEND_API_KEY: optionalText,
  /** Sender, e.g. "Karevo <no-reply@karevo.app>". Resend only sends from a domain verified there. */
  MAIL_FROM: optionalText.refine((v) => v === undefined || v.includes('@'), { message: 'MAIL_FROM must contain an email address' }),
  /** Optional Reply-To for every email, e.g. support@karevo.app. */
  MAIL_REPLY_TO: optionalText.refine((v) => v === undefined || v.includes('@'), { message: 'MAIL_REPLY_TO must be an email address' }),
  /**
   * Google sign-in: a Google Cloud OAuth client of type "Web application".
   * Leave both empty to switch it off; POST /auth/google then answers 503.
   */
  GOOGLE_CLIENT_ID: optionalText,
  GOOGLE_CLIENT_SECRET: optionalText,
  /**
   * Sign in with Apple: the Services ID from Apple's developer site (Identifiers > Services IDs), e.g. "id.karevo.web".
   * Leave empty to switch it off; POST /auth/apple then answers 503.
   */
  APPLE_CLIENT_ID: optionalText,
  /**
   * Push alerts (Web Push, D-45). Make the key pair once with `npx web-push generate-vapid-keys` and keep the
   * private key secret. Leave both empty to switch push off. VAPID_SUBJECT is a contact the browsers' push
   * services can use (mailto: or https:); it defaults to USER_DASHBOARD_URL.
   */
  VAPID_PUBLIC_KEY: optionalText,
  VAPID_PRIVATE_KEY: optionalText,
  VAPID_SUBJECT: optionalText.refine((v) => v === undefined || /^(mailto:|https:\/\/)/.test(v), {
    message: 'VAPID_SUBJECT must start with mailto: or https://',
  }),
  /** stub: auto-verify (development only). manual: Karevo admins verify NINs. */
  NIN_PROVIDER: z.enum(['stub', 'manual']).default('stub'),
  /** Query the Have I Been Pwned range API for new passwords (D-11). */
  BREACHED_PASSWORD_CHECK: boolish.default('true'),
  /** Block consents, sharing and visit QR until the NIN is verified. Off until KYC ships (NIN is optional at sign-up). */
  REQUIRE_VERIFIED_NIN: boolish.default('false'),
});

export type Env = z.infer<typeof envSchema>;

/** Used by ConfigModule; fails startup with every bad key listed. */
export function validateEnv(raw: Record<string, unknown>): Env {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const env = parsed.data;
  const production = env.NODE_ENV === 'production';
  if (production && env.NIN_PROVIDER === 'stub') {
    throw new Error('NIN_PROVIDER=stub is not allowed in production');
  }
  if (production && env.MAIL_TRANSPORT === 'console') {
    throw new Error(
      'MAIL_TRANSPORT=console is not allowed in production: it writes sign-in codes and reset links to the log. ' +
        'Set MAIL_TRANSPORT=resend, RESEND_API_KEY and MAIL_FROM.',
    );
  }
  if (env.MAIL_TRANSPORT === 'resend' && (!env.RESEND_API_KEY || !env.MAIL_FROM)) {
    throw new Error('MAIL_TRANSPORT=resend needs RESEND_API_KEY and MAIL_FROM.');
  }
  if (production && !env.USER_DASHBOARD_URL.startsWith('https://')) {
    throw new Error('USER_DASHBOARD_URL must be the https:// address of the users dashboard in production: emails link to it.');
  }
  if (production && !env.ADMIN_DASHBOARD_URL.startsWith('https://')) {
    throw new Error('ADMIN_DASHBOARD_URL must be the https:// address of the super admin dashboard in production: admin invite emails link to it.');
  }
  if (!env.VAPID_PUBLIC_KEY !== !env.VAPID_PRIVATE_KEY) {
    throw new Error('Set both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY for push alerts, or neither.');
  }
  return env;
}
