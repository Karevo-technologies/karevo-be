// Per-route limits from the spec's "Rate limits" requirement. Use with @Throttle().
const MINUTE = 60_000;

export const LIMITS = {
  default: { default: { limit: 120, ttl: MINUTE } },
  login: { default: { limit: 5, ttl: 15 * MINUTE } },
  /**
   * Google sign-in. Until Google answers there is no account to count against, so this one is per IP,
   * and behind the proxies an IP is shared by many people (D-09). Google's codes can't be guessed, so
   * the limit only needs to slow a flood: it sits well above real use.
   */
  google: { default: { limit: 100, ttl: 15 * MINUTE } },
  register: { default: { limit: 10, ttl: 60 * MINUTE } },
  passwordReset: { default: { limit: 5, ttl: 60 * MINUTE } },
  /** Sending an email code (sign-up, sign-in). Each address has its own stricter limits (email-codes.ts). */
  emailCode: { default: { limit: 10, ttl: 15 * MINUTE } },
  /** Checking an email code. Each code also allows only 5 guesses. */
  emailCodeCheck: { default: { limit: 20, ttl: 15 * MINUTE } },
  pin: { default: { limit: 10, ttl: 15 * MINUTE } },
  /** Routes that check a password or 2FA code for a signed-in user. */
  accountSecurity: { default: { limit: 10, ttl: 15 * MINUTE } },
  /** Organisation patient lookups and visit QR redemption: slows enumeration of Karevo IDs. */
  patientLookup: { default: { limit: 60, ttl: 15 * MINUTE } },
  /** Verification documents: each upload is read into memory and encrypted. */
  orgDocument: { default: { limit: 30, ttl: 15 * MINUTE } },
  /** Admin audit searches (admin spec §6: monitor bulk searching). */
  adminAudit: { default: { limit: 60, ttl: 15 * MINUTE } },
  shareTokenCreate: { default: { limit: 20, ttl: 60 * MINUTE } },
  /** New support requests, per account. */
  supportCreate: { default: { limit: 5, ttl: 60 * MINUTE } },
  /** Replies on support requests, per account. */
  supportReply: { default: { limit: 30, ttl: 15 * MINUTE } },
  /** Sign in with Apple, like Google. */
  apple: { default: { limit: 100, ttl: 15 * MINUTE } },
  /** Turning push alerts on or off on a browser. */
  push: { default: { limit: 20, ttl: 15 * MINUTE } },
};
