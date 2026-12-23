# Auth module

This module handles sign-in, sessions and the refresh cookie. It is the reference implementation: copy its patterns (DTOs, `AppException`, activity events, transactions) in the other modules.

| Endpoint | State |
| --- | --- |
| `POST /auth/register/start` | done: emails a 6-digit sign-up code (D-32) |
| `POST /auth/register/verify` | done: checks the code, returns a one-time `signupToken` |
| `POST /auth/register` | done: needs the `signupToken` |
| `POST /auth/login` | done, including the 2FA and email-confirmation challenge branches |
| `POST /auth/email/verify` | done: older account's sign-in code, finishes sign-in |
| `POST /auth/email/resend` | done |
| `POST /auth/google` | done: sign in or sign up with Google |
| `POST /auth/2fa/verify` | stubbed |
| `POST /auth/refresh` | done |
| `POST /auth/logout` | done |
| `POST /auth/password/forgot` | done: emails a reset link |
| `POST /auth/password/reset` | done |

All of these routes are `@Public()`, so `JwtAuthGuard` skips them.

## Files

- `auth.service.ts`: registration, login, email confirmation, Google, password reset, refresh and logout logic.
- `email-codes.ts`: issues and checks the 6-digit email codes, and the sign-up token (D-32).
- `session.service.ts`: creates, rotates, revokes and validates sessions. Settings uses it for the Devices endpoints.
- `jwt-auth.guard.ts`: global guard. It checks the bearer token, then the session behind it, then `@RequireVerifiedNin()`.
- `refresh-cookie.ts`: the `karevo_rt` cookie (HttpOnly, SameSite=Strict, `Path=/api/v1/auth`).
- `device.ts`: turns the user agent into a device name such as "Chrome on Windows".
- `password-policy.ts`: placeholder breached-password list (D-11).
- `google-identity.ts`: swaps the Google popup's one-time code for a verified Google identity.

Emails go through `src/mail/mail.service.ts` (D-33); their wording is in `src/mail/templates.ts`.

## How it works

- **Sign-up** is three calls, so nobody can open an account on an address they can't read:
  1. `register/start {email}` always answers `202`, whether or not the address has an account, and both cases send exactly one email: a code for a new address, or "you already have a Karevo account" for a known one. The response and its timing don't reveal which. A known address still gets a code row that can never match, so `register/verify` fails the same way for it.
  2. `register/verify {email, code}` returns `{signupToken}`: random, stored as a SHA-256 hash, valid for 30 minutes and for one account.
  3. `register {…, signupToken}` validates the body, rejects common passwords, checks the email is unused (`409`), then spends the token and creates the user (with `emailVerifiedAt` set), preferences, the session and an activity event in one transaction. A missing, used or expired token is `400` with a `signupToken` field error.
- **Email codes** (`email-codes.ts`): 6 digits from `crypto.randomInt`, stored only as an HMAC with `BLIND_INDEX_KEY` and compared in constant time. A code lasts 10 minutes and allows 5 guesses, counted before the comparison. A new code cancels the earlier ones. Each address gets at most one code a minute, 5 an hour and 10 a day per purpose; the checks run under a Postgres advisory lock, so parallel requests can't slip past them. Rows are deleted after a day (`ExpiryJob`).
- **Login:** any wrong factor (unknown email, wrong password, deactivated account) gives the same `401 INVALID_CREDENTIALS`. An unknown email still runs an Argon2 check, so response time doesn't reveal which emails exist. Failures on a real account are logged to its activity.
- **Older accounts** (made before email codes, `emailVerifiedAt` null): after the right password, login answers `200 {emailVerificationRequired: true, challengeToken}` and emails a sign-in code. The challenge token is a 15-minute JWT with `typ: "email"`, which the guard never accepts as an access token. `email/verify {challengeToken, code}` sets `emailVerifiedAt` and finishes sign-in (2FA still applies); `email/resend {challengeToken}` sends a new code. Signing in again within a minute reuses the code already sent.
- **Refresh:** rotates the secret, at most once a minute. A secret replaced under a minute ago still works, because a reload can lose its replacement; replaying an older one revokes the session (D-13). The cookie is cleared only on `401`.
- **Logout:** revokes the session if the cookie is valid, and always clears the cookie.
- **Google:** the dashboard opens Google's popup (Google Identity Services `initCodeClient`, popup mode) and posts the one-time `code`. We exchange it with `GOOGLE_CLIENT_SECRET` (redirect URI `postmessage`) and verify the ID token; the email must be verified by Google. A known Google id signs in, with 2FA and deactivation as in login. An unknown one creates the account, with `emailVerifiedAt` set and `hasPassword: false` (no NIN; the stored hash is of a random secret nobody knows). An unknown Google id whose email already has an account gets `409`: we never link automatically, because accounts from before email codes may not belong to whoever owns the address, and linking would let that person in (pre-account takeover). Origin-checked like refresh. `503` when `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` are unset.
- **Accounts without a password** (`hasPassword: false`): changing or setting the password, a first PIN, turning 2FA off and deactivating take a `googleCode` from a fresh Google popup instead of the password. The account module checks it belongs to the same Google account (`googleSub`). Accounts with a password must use the password.

## 2FA

Implement `AuthService.verifyTwoFactor`:

1. Verify `challengeToken` with `JwtService`. Its `typ` must be `"2fa"`. If it is expired or invalid, return `401 UNAUTHENTICATED`.
2. Load the user and decrypt `twoFactorSecretEnc`. Check `code` as TOTP: 30-second step, 1 step of drift allowed. Use a maintained library such as `otplib`.
3. A wrong code gives `401 INVALID_CREDENTIALS` and an activity event. The route is already throttled like login.
4. On success, do what `login` does: `sessions.create`, a "Signed in" event and `issueAccessToken`. Return `{ body, refreshToken }`; the controller sets the cookie.

Enabling and confirming 2FA is in the account module (D-01).

## Password reset

`forgotPassword` always answers `202` straight away and does the rest in the background, so neither the response nor its timing shows whether the address has an account. For an active account it:

- locks the user row (`SELECT … FOR UPDATE`) and allows one link a minute and 5 an hour;
- creates a `PasswordResetToken` (`tokenHash = sha256(token)`, `token = crypto.randomToken()`), valid for 30 minutes;
- emails `USER_DASHBOARD_URL/reset-password#token=…`. The token is after `#`, so it never reaches server logs or `Referer` headers. Accounts without a password get "Set a password" wording.

`resetPassword`:

- Finds the token by `sha256(dto.token)`. It must be unused and unexpired, and the account active; otherwise `400 VALIDATION_FAILED` with a `token` field error.
- Applies the register password rules, including `PasswordPolicyService.isBreached()`.
- In one transaction: updates `passwordHash`, sets `hasPassword`, sets `emailVerifiedAt` if it was empty (the link proved the address), marks the token used, revokes all of the user's sessions, and records an `auth` event "Password reset".
- Then emails "your password was changed", so the owner hears about a reset they didn't make.

## Sign in with Apple (D-45)

- `GET /auth/apple/nonce` gives the browser a one-time nonce and keeps it in a 10-minute httpOnly cookie (`karevo_an`, path /api/v1). The app passes it to Apple's popup, and Apple copies it into the ID token.
- `POST /auth/apple` `{ idToken, name? }`: `AppleIdentityService` checks the token's RS256 signature against https://appleid.apple.com/auth/keys (cached for an hour), the issuer, `APPLE_CLIENT_ID` as audience, expiry, a verified email and the nonce, then spends the cookie. Then it works like `POST /auth/google`: sign in, 2FA challenge, a new account (`appleSub`, no usable password), or 409 when the email already has an account.
- With no password, `PUT /me/password`, `PUT /me/pin` and `POST /me/deactivate` take `appleIdToken` from a fresh Apple sign-in instead, with a new nonce.
- `APPLE_CLIENT_ID` empty: both answer 503 and the app hides the button.

## New sign-in alerts (D-45)

Patient sign-ins (password, Google, Apple, 2FA, email code) set `karevo_dev`, a random httpOnly cookie under /api/v1/auth that lasts 400 days. `SessionService.create` keeps its hash in `KnownDevice` and reports `newDevice` when the browser is new to an account that already knew another. `AuthService` then calls `AlertsService.newSignIn`, which emails and pushes per the person's Notifications switches (`src/modules/alerts/README.md`).

## Still to do here

- IP-to-city lookup for `session.location`, currently `null`.
- Replace the breached-password list (D-11).
- Redis-backed throttler storage before running more than one instance (D-09).
- Real client IPs behind Render and Vercel, so the per-IP parts of the rate limits count per visitor again (D-09).
- Linking a Google account to an existing account, chosen by its owner while signed in.
