# Decisions

These are the places where the backend departs from, or adds to, its specs: the **Karevo Users Dashboard — Backend Technical Spec** (Oct 28, 2026) for D-01 to D-21 and D-32 onwards, and the admin spec plus [ORG_AND_ADMIN_PLAN.md](ORG_AND_ADMIN_PLAN.md) for D-22 to D-31. Each entry says what was decided and why. Review them, and change the spec or the code wherever you disagree.

Status: **Proposed** until reviewed. Change it to **Accepted** or **Rejected** in the entry itself.

## Endpoints added or changed

The spec defines 32 endpoints. The scaffold has 43: eleven are added (D-01, D-02, D-03, D-05, D-32 and D-34), one changes its method (D-04), and `POST /auth/register` takes a new field (D-32).

| # | Change | Endpoint(s) |
| --- | --- | --- |
| D-01 | 2FA login step and confirmation | `POST /auth/2fa/verify`, `POST /me/2fa/confirm` |
| D-02 | Setting the first PIN, and checking a PIN | `PUT /me/pin` (first-PIN mode), `POST /me/pin/verify` |
| D-03 | Password reset | `POST /auth/password/forgot`, `POST /auth/password/reset` |
| D-04 | Export is `POST`, not `GET` | `POST /me/export` |
| D-05 | The ID-card endpoint the spec mentions | `GET /me/id-card` |
| D-32 | Email codes at sign-up, and once for older accounts | `POST /auth/register/start`, `POST /auth/register/verify`, `POST /auth/email/verify`, `POST /auth/email/resend`; `signupToken` on `POST /auth/register` |
| D-34 | Google sign-in | `POST /auth/google` |

### D-01 · 2FA login step · Proposed

The spec has `PUT /me/2fa` return a `setupUri`, but it has no way to confirm the setup and no 2FA step at login.

- `PUT /me/2fa {enabled: true}` stores an encrypted TOTP secret and returns `{ enabled: false, setupUri }`. 2FA is not active yet.
- `POST /me/2fa/confirm {code}` checks the code against the secret, sets `twoFactorEnabled`, and returns `{ enabled: true }`.
- `PUT /me/2fa {enabled: true}` returns `409` while 2FA is already on, so the active secret is never replaced.
- `PUT /me/2fa {enabled: false}` requires either `password` or a current `code` while 2FA is on. Cancelling an unconfirmed setup needs neither.
- Each TOTP code works once: the accepted time step is stored in `twoFactorLastStep`, and codes at or below it are refused.
- When 2FA is on, `POST /auth/login` returns `200 { twoFactorRequired: true, challengeToken }`, with no tokens and no cookie. `challengeToken` is a JWT with `typ: "2fa"` that lasts 5 minutes. `POST /auth/2fa/verify {challengeToken, code}` then completes the login exactly as a normal login does.

TOTP only. This answers the spec's open question "TOTP app, SMS, or both?" provisionally: SMS adds cost and SIM-swap risk.

### D-02 · PIN setup and verification · Proposed

`PUT /me/pin` requires a `currentPin`, so there was no way to set the first PIN. There was also no endpoint to check a PIN, even though the spec rate-limits PIN attempts.

- `PUT /me/pin` with `{ password, newPin }` when the account has no PIN yet; with `{ currentPin, newPin }` after that.
- `POST /me/pin/verify {pin}` returns `204` on success. After 5 wrong attempts it locks PIN checks for 15 minutes with `423 ACCOUNT_LOCKED` (`pinFailedCount`, `pinLockedUntil`). The lock covers PIN checks only, not password login.
- Trivial PINs (`0000`, `1234`, …) are rejected using `isTrivialPin()`.

### D-03 · Password reset · Proposed

The spec has no forgot-password flow.

- `POST /auth/password/forgot {email}` always returns `202` straight away and sends in the background, so neither the answer nor its timing reveals whether an account exists. It stores the SHA-256 of a random token with a 30-minute expiry and emails `USER_DASHBOARD_URL/reset-password#token=…` (D-33). The token sits after `#`, so it never reaches a server log or a `Referer` header. Each account gets at most one link a minute and 5 an hour.
- `POST /auth/password/reset {token, newPassword}` applies the same password rules as registration, marks the token used, **revokes every session**, and logs an `auth` event. Opening the link proves the address, so it also sets `emailVerifiedAt` if empty (D-32) and `hasPassword` (D-34). Then it emails the owner that the password changed, so a reset they didn't ask for doesn't go unnoticed.

### D-04 · `POST /me/export` · Proposed

The spec lists `GET /me/export` returning `202`. Starting a job is a side effect, so `GET` is the wrong method: browsers and proxies may prefetch or retry it. The endpoint creates a `DataExportJob` row.

### D-05 · `GET /me/id-card` · Proposed

The spec says NINs are masked "everywhere except the owner's ID card endpoint", but it never defines that endpoint. `GET /me/id-card` returns `{ karevoId, name, nin, ninStatus }` with the NIN unmasked. Every other response masks it, `GET /me` included.

## Data and authorisation

### D-06 · Record category maps to consent scope · Proposed

The spec says organisations see a record only through a consent "whose scope covers it", but records had only a free-text `type`.

Each `HealthRecord` therefore gets a `category` drawn from the same enum as consent scopes and share categories. It can be any value except `full`. A scope covers a record when it includes the record's `category` or `full`. The `id` scope covers identity data (`name`, `karevoId`, masked NIN) and no records.

Organisations must set `category` when they upload a record.

### D-07 · Share tokens · Proposed

- The plain `code` appears only in the `POST /share-tokens` response. The database stores an HMAC of it (`codeHash`), and `GET /share-tokens` never returns it.
- A token is **dead** when `revokedAt` or `usedAt` is set, or `expiresAt` is in the past. This is computed on read, so expiry needs no sweep job.
- `single` tokens have `expiresAt = null` and die on first use.
- The expiry enum is stored as `1h | 24h | 7d | single`. The Prisma client calls these `h1 | h24 | d7 | single`, and `EXPIRY_TO_DB` and `EXPIRY_FROM_DB` convert between the two.
- The endpoint organisations use to redeem a token belongs to the organisation API and is not defined here. It must compare HMACs, check that the token is not dead, set `usedAt` for `single` tokens, and log an event on the user's timeline.

### D-08 · Encryption in the application, not `pgcrypto` · Proposed

NIN, linked-ID numbers, record `details` and the TOTP secret are encrypted in Node with AES-256-GCM (`CryptoService`), using `DATA_ENCRYPTION_KEY`.

With `pgcrypto`, the key would travel inside SQL statements, where it can end up in query logs and `pg_stat_statements`. Encrypting in the application keeps the key out of the database entirely.

Lookups on encrypted values use an HMAC blind index keyed by `BLIND_INDEX_KEY` (`ninHash`, `codeHash`).

Not built yet: key rotation. When it's needed, prefix each ciphertext with a key version.

### D-18 · The NIN is also a linked ID · Proposed

Registration creates a `LinkedId` of type `nin`, and the NIN verification job keeps its `status` in step with `user.ninStatus`. This way the Linked IDs screen shows the NIN with no special case.

### D-19 · `ScanRequest` table · Proposed

The QR flow needs somewhere to store an organisation's request between `POST /scan/resolve` and `POST /scan/:requestId/confirm`, so a `ScanRequest` table was added. The QR payload format is still an open question (see the sharing README).

### D-35 · Karevo IDs have 12 digits · Proposed

The spec's example ID, `KV-2847-9931`, has 8 random digits. The team asked for four more, so IDs now look like `KV-2847-9931-4410`.

- That makes a trillion possible IDs instead of 100 million, so an ID is far harder to guess, or to hit by mistyping someone else's. An ID only finds a patient: organisations still need a consent or a visit to see anything (D-28).
- `CryptoService.karevoId()` draws each block with `crypto.randomInt`. `AuthService.uniqueKarevoId` draws again if the ID is taken, and the unique index rejects a duplicate.
- The migration `20261220120000_longer_karevo_ids` adds a fourth random block to every existing ID and keeps its first 8 digits, so IDs stay unique. Anyone who wrote down their old ID finds the new one on their ID card.
- The API (`KAREVO_ID_REGEX`) and the search boxes in the organisation and admin dashboards all check the format. Deploy them together: until the dashboards are updated, their search boxes refuse the new IDs.
- Activity entries written before the change keep the 8-digit ID they were written with.

## Sessions and security

### D-09 · Throttling instead of account lockout · Proposed

The spec returns `423` after 5 failed logins "per account". Anyone who knows a user's email could then lock that user out on purpose.

Instead, login is throttled at 5 attempts per 15 minutes per **IP + email** pair. Every failure still appears in the user's activity log. Account lockout (`423`) is used for PINs only (D-02).

**Who a limit counts against** (`rateLimitKey`, used by `KarevoThrottlerGuard`), most specific first:

1. A valid access token: that account (patient, organisation member or admin).
2. A valid sign-in challenge (email code, 2FA): the account signing in.
3. An email address in the body: that address with the IP.
4. A one-time token in the body (password reset, invites): a hash of that token.
5. Refreshing or ending a session: that session.
6. Anything else: the IP.

Only tokens this API signed can name an account, so nobody can spend another person's limit. Varying an address or a token only earns a fresh limit of one's own.

Why not the IP alone: behind Render's proxy and the users dashboard's Vercel `/api` rewrite, `req.ip` is a proxy's address, shared by many people. On 2026-12-19, probes of `x-ratelimit-remaining` on the live API showed requests from one machine landing in different counters, and direct requests sharing counters with requests made through the dashboard. Keyed by IP alone, everyone shared a few counters: about 10 completed sign-ups an hour on each, and anyone could block sign-in for everybody.

Known gaps:

- Until the API sees real client IPs, nothing limits one client across many addresses or tokens. Sign-up codes, the one email anyone can make us send to any address, therefore also have one limit for everyone: `SIGNUP_CODES_PER_HOUR`, 500 an hour (`email-codes.ts`). Password reset emails only reach existing accounts and keep their per-account limits.
- Google sign-in has no account to count against until Google answers, so it counts per IP, at 100 per 15 minutes (`LIMITS.google`).
- To get real client IPs back, either send the visitor's IP from Vercel in a header protected by a shared secret, or serve the dashboard and API from one site (for example dashboard.karevo.id and api.karevo.id) so browsers call the API directly. Then check the header chain on Render and set `TRUST_PROXY` to match.
- An attacker spread across many IPs is not slowed by the per-IP part. Add a CAPTCHA after repeated failures, or a slower per-account backoff, before launch.

Throttler storage is in memory. Move it to Redis before running more than one instance.

### D-10 · Extra error codes · Proposed

Codes added to the spec's table:

- `UNAUTHENTICATED` (401): missing, invalid or revoked token. The client should send the user to `/login` and should not try to refresh.
- `NOT_IMPLEMENTED` (501): scaffolded endpoints.
- `FORBIDDEN` (403): for example, a refresh request from an untrusted origin.
- `INTERNAL_ERROR` (500): never carries any detail.

`TOKEN_EXPIRED` is still the only code that means "refresh once, then retry".

### D-11 · Breached-password check · Proposed

`PasswordPolicyService` (`password-policy.ts`) checks every new password: patient sign-up, password reset and change, and organisation invite acceptance. It first checks a small local deny-list, then the Have I Been Pwned range API. Only the first 5 hex characters of the password's SHA-1 hash leave the server.

If the API is down or slow, the check **fails open** and the password is allowed, so an outage never blocks sign-up. `BREACHED_PASSWORD_CHECK=false` turns the remote check off; the tests do this.

### D-12 · The session is checked on every request · Proposed

`JwtAuthGuard` looks up the session behind the access token's `sid` on each request. This costs one indexed read per request, and in return removing a device or signing out other sessions takes effect immediately, not up to 15 minutes later.

The same check enforces **auto sign-out** on the server. A session idle for longer than `autoSignOutMinutes` is revoked, and `0` turns the limit off.

`lastActiveAt` is written at most once a minute per session.

### D-13 · Detecting a reused refresh token · Proposed

The refresh token is `<sessionId>.<secret>`, and the secret changes on every refresh. If a request presents the right session id with an old secret, the token was replayed, so the whole session is revoked and the event is logged.

**Grace period (2026-12-20).** Reloading the page while a refresh is in flight loses the answer and its new cookie, so an honest browser sends the old secret again. On slow connections this signed people out. Now a secret works for 60 seconds after it is replaced:

- The next secret is an HMAC of the current one, so a repeat within the 60 seconds gets the *same* replacement. The order in which answers arrive doesn't matter, and only hashes are stored.
- A secret is replaced at most once a minute, so the one before it always gets the full 60 seconds.
- After that, an old secret ends the session as before. A stolen token therefore still gives itself away once the thief and the owner have both used it, at most a minute later than before.
- The refresh cookie is cleared only when the session is really over (`401`), not when the database was slow.

**Client requirement:** run one refresh at a time. Two tabs refreshing at once are covered by the grace period, but the `apiFetch` wrapper must share a single in-flight refresh promise.

### D-14 · Refresh cookie across origins · Proposed

The refresh cookie is `HttpOnly; SameSite=Strict; Path=/api/v1/auth`. A `SameSite=Strict` cookie is sent only when the API and the dashboard share a registrable domain, for example `api.karevo.ng` and `app.karevo.ng`. Deploy them that way.

The client must call the API with `credentials: 'include'`, and CORS allows credentials only for the origins in `CORS_ORIGINS`.

For CSRF, on top of `SameSite=Strict`, `/auth/refresh` and `/auth/logout` reject requests whose `Origin` header is not on that list.

### D-15 · Which actions need a verified NIN · Proposed

`@RequireVerifiedNin()` (`403 NIN_NOT_VERIFIED`) applies to:

- approving, declining or revoking a consent
- creating a share token
- `POST /scan/resolve` and `POST /scan/:requestId/confirm`

Reads stay open, so a user whose NIN is still pending can see the dashboard.

### D-20 · How the 2FA challenge is returned · Proposed

The challenge is a `200` with `twoFactorRequired: true`, not an error status. It is a normal step of the login flow, and the client can branch on the response body.

### D-21 · Stub NIN provider · Proposed

`NIN_PROVIDER=stub` marks every pending NIN verified within about a minute, so engineers can exercise the NIN-gated flows locally. Startup fails if the stub is configured in production.

### D-32 · Email ownership codes · Proposed

In the spec, sign-up creates an account for whatever address is typed, without checking that the person can read it. Anyone could open an account in someone else's name, and receive nothing that proves otherwise.

- Sign-up is three calls. `POST /auth/register/start {email}` emails a 6-digit code. `POST /auth/register/verify {email, code}` returns a `signupToken`. `POST /auth/register` requires it: the token is random, stored as a SHA-256 hash, valid for 30 minutes, and spent in the transaction that creates the account.
- `register/start` always returns `202`. If the address already has an account, its owner gets a "you already have a Karevo account" email instead of a code. The answer and its timing don't reveal which addresses are registered, and the owner learns that someone tried.
- Codes come from a CSPRNG, are stored as an HMAC (`BLIND_INDEX_KEY`) and compared in constant time. Each lasts 10 minutes and allows 5 guesses, counted before checking; a new code cancels the old ones. Per address and purpose: one a minute, 5 an hour, 10 a day, enforced under a Postgres advisory lock so parallel requests can't slip past. The route throttles (`emailCode`, `emailCodeCheck`) apply on top, and sign-up codes also have one limit for everyone, 500 an hour (D-09). At most 50 guesses a day against a million possible codes gives a guesser a 1-in-20,000 chance per address per day.
- Accounts made before this have `emailVerifiedAt = null` and confirm their address once, at their next password sign-in: `POST /auth/login` returns `200 {emailVerificationRequired: true, challengeToken}` and emails a code, `POST /auth/email/verify {challengeToken, code}` confirms it and signs in (2FA still applies), and `POST /auth/email/resend {challengeToken}` sends another. The challenge token is a 15-minute JWT with `typ: "email"`, which the guard never accepts as an access token. Accounts made with Google, and passwords reset by email link, count as confirmed.

Codes rather than links: the code is typed into the tab that asked for it, so the account is finished on the device that started it, and mail scanners that open every link can't confirm anything.

### D-33 · Email delivery through Resend · Proposed

`MailService` sends through Resend's REST API with `fetch` (no SDK): `MAIL_TRANSPORT=resend`, `RESEND_API_KEY`, `MAIL_FROM`. `MAIL_TRANSPORT=console`, the development default, writes each email to the log instead.

- The API refuses to start in production with `console` (it would write codes and reset links to the log), with `resend` but no key or sender, or with a `USER_DASHBOARD_URL` that isn't https.
- Emails are plain text plus simple HTML, with no images, tracking pixels or click tracking. Codes are kept out of the subject and the preview line that phones show in notifications. Every email ends by saying Karevo never asks for a password or code by phone, chat or email.
- A failed send answers `503 EMAIL_NOT_SENT` where the person waits for the email (codes). Emails sent in the background (reset links, "password changed") are logged instead. Failure logs name the subject, never the address, code or link.
- The sending domain must be verified in Resend with the DNS records it gives (SPF and DKIM), plus a DMARC record.

### D-34 · Google sign-in · Proposed

The spec has email and password only. `POST /auth/google {code}` takes the one-time code from Google's popup (Google Identity Services, code model), exchanges it on the server with `GOOGLE_CLIENT_SECRET`, and verifies the ID token. Google must report the email as verified. No Google token reaches the browser or is stored; the account keeps only Google's user id (`googleSub`).

- A known Google id signs in, with 2FA and deactivation handled as in login. An unknown one creates an account with `emailVerifiedAt` set and `hasPassword: false`.
- If the address already belongs to a Karevo account, the answer is `409` and nothing is linked. An account made before D-32 may have been opened by someone else in the address owner's name; linking would hand the owner an account whose creator still knows its password (pre-account takeover).
- Accounts without a password confirm sensitive changes (setting or changing the password, a first PIN, turning 2FA off, deactivating) with a fresh Google popup: the request carries `googleCode`, and the API checks it belongs to the same `googleSub`. "Forgot password" also works for them and sets their first password.
- Origin-checked like refresh. `503` when `GOOGLE_CLIENT_ID` or `GOOGLE_CLIENT_SECRET` is unset. The users dashboard hides its Google buttons when `VITE_GOOGLE_CLIENT_ID` is unset.

## Response shapes

### D-16 · The records list leaves out `details` · Proposed

`GET /records` returns no `details`; only `GET /records/:id` decrypts and returns them. Lists stay cheap, and the full text is decrypted only when the user opens a record.

### D-17 · The consent `history` tab · Proposed

`?status=history` means status `declined`, `revoked` or `expired`. `pending` and `active` map one-to-one to their status.

## Organisation and admin APIs

These entries come from [ORG_AND_ADMIN_PLAN.md](ORG_AND_ADMIN_PLAN.md), which is where the product questions (Q1–Q7) were settled. The details are in the [org](../src/modules/org/README.md) and [admin](../src/modules/admin/README.md) module READMEs.

### D-22 · Three separate login realms · Proposed

Patients, organisation staff and Karevo admins each have their own account table, session table, token `typ` and refresh cookie:

| Realm | Table | Token `typ` | Cookie | Path |
| --- | --- | --- | --- | --- |
| Patient | `User` | `access` | `karevo_rt` | `/api/v1/auth` |
| Organisation | `OrgMember` | `org_access` | `karevo_org_rt` | `/api/v1/org/auth` |
| Admin | `AdminUser` | `admin_access` | `karevo_admin_rt` | `/api/v1/admin/auth` |

Admin tokens are signed with `JWT_ADMIN_SECRET`, which must differ from `JWT_ACCESS_SECRET` (admin spec §2.1). Each realm's guard refuses the other two realms' tokens, and the wiring test checks every pair.

One table with a `role` column would have been less code, but then a single bug in a role check could let a patient token reach organisation or admin routes. Separate realms make that mistake a type error and a failing test instead.

Session rotation, replay detection (D-13) and per-request checks (D-12) are shared through `src/common/sessions`. Session lifetimes: organisation 7 days with a 1-hour idle limit; admin 12 hours with a 15-minute idle limit.

### D-23 · Admin MFA is mandatory, set up at first sign-in · Proposed

Admins have no account settings page, so MFA can't be opt-in the way it is for patients (D-01). On an admin's first sign-in, the login response includes a `setupUri`. The first valid code both confirms the authenticator and completes the sign-in. After that, every sign-in needs a code.

Admins are created only with `npm run admin:create`, which prints a one-time password. There is no admin sign-up and no way to manage admins from the console yet.

Known gap: there is no MFA reset. If an admin loses their authenticator, clear `totpSecretEnc` and `totpConfirmedAt` in the database, and they set it up again at their next sign-in.

### D-24 · Manual NIN verification · Proposed

No NIN vendor is contracted, and the stub provider (D-21) can't run in production. `NIN_PROVIDER=manual` leaves every NIN `pending` and turns off the verification job. Admins then decide with `POST /admin/users/:id/nin {decision: verified | failed, reasonCode, note?}`.

The plan named this `POST /admin/users/:id/nin/verify`. It became one route with a `decision` field so that a failure is recorded the same way as a success.

Production should use `manual` until a vendor's provider is written. `render.yaml` sets it.

### D-25 · No 2FA for organisation staff in the beta · Proposed

Staff sign in with email and password only. Every staff account is created by invitation, organisation access is limited to verified organisations, and every record read is audited (D-28). Staff can now turn on authenticator codes (D-39). Staff reset a forgotten password by email (D-37).

### D-26 · Invite links go only to the invitee's email · Done

The link (`ORG_DASHBOARD_URL/auth/accept-invite?token=…`) is a credential: it sets the account's password. The token is stored only as a SHA-256 hash, works once, expires after 7 days, and stops working when a new invite is sent.

It used to be returned by `POST /org/members`, `POST /org/members/:id/invite`, `POST /admin/orgs` and `POST /admin/orgs/:id/admins`, so the dashboards could show it before email worked. Email works now (D-33), so those responses return only `inviteExpiresAt`. Karevo admin invites (`POST /admin/admins` and `POST /admin/admins/:id/invite`) work the same way; their link points at `ADMIN_DASHBOARD_URL/auth/accept-invite?token=…`, and the API refuses to start in production if that address isn't https. The person sending an invite never sees the link and can't use it to take over the new account.

The email is sent inside the invite's transaction: if it can't be sent, the invite is undone and the sender sees an error, never an invite that silently didn't arrive. To get a new link to someone, send the invite again; that also cancels the old link.

### D-27 · Audit tables are append-only in the database · Proposed

The admin spec requires a tamper-evident audit trail. A Postgres trigger refuses `UPDATE` and `DELETE` on `AdminActionLog` and `RecordAccessEvent`, so the application can't change history even with a bug or a compromised service account.

The only bypass is the transaction-local setting `karevo.audit_maintenance = 'on'`, which the development seed uses to reset demo data. The application never sets it.

A user with database owner rights can still drop the trigger. Before launch, run the application as a database role that doesn't own these tables.

### D-28 · Organisations read records only through a consent or a visit, and every read is audited · Proposed

An organisation can read a patient's records only through:

- an active, unexpired consent whose scope covers the record's category (D-06), or
- a visit grant, which lasts 2 hours and covers every record.

Each read writes one `RecordAccessEvent` per record, plus an entry in both the patient's and the organisation's activity, all **in the same transaction as the read**. If those writes fail, the read fails, so no read goes unrecorded. Record lists without contents (`GET /org/records`) are not audited.

**Visit QR (plan Q2).** The patient creates a code with `POST /me/visit-qr` (needs a verified NIN), and the organisation redeems it with `POST /org/visits`. Codes are single-use, last 5 minutes and are stored only as a SHA-256 hash. If a code is redeemed twice at once, only one redemption is accepted.

### D-29 · Organisation status controls access · Proposed

`Organisation.status` (`pending | verified | rejected | suspended`) replaces the boolean `verified`, and the migration keeps existing verified rows verified.

- Admins move organisations between statuses, and every change needs a reason code. The allowed transitions are in the admin README.
- Until an organisation is `verified`, its staff can sign in and edit the profile, but patient routes return `403 ORG_NOT_VERIFIED`. Since D-36, inviting the team also needs a verified organisation.
- Rejecting or suspending an organisation revokes every staff session, and the per-request session check refuses it from then on.

### D-30 · Admin action logging · Proposed

Every admin state change carries a `reasonCode` from a fixed list (`REASON_CODES`), so the log can be queried, and `other` requires a note. The log entry is written in the same transaction as the change.

Some reads are logged as well: looking up a patient (`user.view`) and failed sign-ins. That way, unusual browsing of patient accounts appears in the audit trail. Admins see patient metadata only, never record contents.

### D-31 · Health check and deployment · Proposed

`GET /api/v1/health` is public and not rate-limited. It returns `200` when the database answers and `503` when it doesn't, so Render restarts or holds traffic.

`npm start` runs `node dist/main`. Running `nest start` in production recompiles TypeScript and ran out of memory on Render. `render.yaml` builds once, runs `prisma migrate deploy` at start, and uses a paid instance, because the free plan sleeps and that stops the scheduled jobs.

Render's own health check uses `GET /api/v1/health/live` instead, which doesn't touch the database (D-47).

### D-36 · Organisations sign up by themselves and upload documents before approval · Decided 2026-12-20

Until now only a Karevo admin could create an organisation. Anyone can now register one at `/org/auth/register`, and nothing about patients opens until Karevo has checked it.

**Sign-up.** The same three steps as patients (D-32), with a separate code purpose (`org_signup`), so a patient code can't create an organisation. Both count towards the same hourly cap on sign-up emails. The person who signs up is the first admin.

**Documents.** `registration` (CAC certificate, or the gazette or ministry letter of a public institution) and `representative_id` (ID of the authorised person) are always required. `licence` is required for hospitals, clinics, labs, pharmacies and insurers.

- Files are PDF, JPG or PNG up to 4 MB. The type is read from the file's contents, not its name.
- They are encrypted with AES-256-GCM and stored in Postgres. This needs no new service, and three files per organisation is small. Move them to object storage if uploads grow, for example for patient records.
- Every time an admin opens one, it is written to the admin action log.

**What is reviewed is what is approved.** Submitting locks the documents and the registered details (name, type, CAC number, authorised person). `request-changes` unlocks them. After approval the details stay locked, or a verified clinic could rename itself to a well-known hospital. `approve` is refused without submitted documents, including for organisations Karevo created.

**Invites need a verified organisation.** An invite is an email from Karevo that carries the organisation's name, so an unchecked one could send it under any name.

**Not decided yet:** how long to keep the documents of rejected or abandoned organisations.

### D-37 · Password reset for organisation staff · Decided 2026-12-20

Staff could only recover a forgotten password by being removed and invited again, which left an organisation's only admin locked out. They now reset it by email, with the same rules as patients (D-03):

- `POST /org/auth/password/forgot {email}` always answers `202` straight away and sends in the background, so it doesn't reveal who has an account. Only active members of an organisation that isn't suspended or rejected get an email: at most one a minute and 5 an hour.
- The link is `ORG_DASHBOARD_URL/auth/reset-password#token=…`. It works once, for 30 minutes, and a newer link cancels it. Only its SHA-256 is stored.
- `POST /org/auth/password/reset {token, newPassword}` sets the password, ends every session, adds "Password Reset" to the organisation's Activity page, and emails the owner that it changed.

Staff have no second factor yet (D-25), so whoever reads a staff member's inbox can get into their account. That was already true of invites; it is one more reason to add 2FA.

### D-38 · One security log for every realm · Decided 2026-12-21

Before this, sign-in events were scattered: patients' went to their own activity list, admins' to the admin action log, and organisation staff sign-ins, sign-outs and every rate-limited or refused request were not recorded at all. Security reviewers need one place to answer "who tried to get in, from where, and what happened".

`SecurityEvent` records, for patients, staff and admins:

- **Getting in:** account created, sign-in (and how), failed sign-in with the reason (unknown account, wrong password, deactivated, invite not accepted, suspended organisation…), failed 2FA or email code.
- **Getting out:** sign-out, idle sign-out, sessions ended by removing a device, signing out elsewhere or being removed from a team, and a replayed refresh token (D-13).
- **Changing how someone gets in:** password reset requested, completed or tried with a bad link; password, PIN and 2FA changes; a wrong password when confirming a sensitive change; deactivation.
- **Turned away:** every request refused by a rate limit (`429`) or a role or status check (`403`).

Each entry keeps the IP, the raw `X-Forwarded-For` chain, the device, the method and path (never the query string), a short reason and the session. A typed address is stored only as an HMAC (for exact lookups) and a hint such as `ad***@clinic.com`; passwords, codes and tokens never are.

- **Append-only** in the database, by the same trigger as the other audit tables (D-27). No foreign keys, so the trail outlives deleted accounts.
- **Never blocks people:** if writing an entry fails, the request goes on and the failure is logged. Entries that describe a change are written in its transaction, so a rolled-back change leaves no entry.
- Each entry is also one JSON line in the application log (`"security":true`), ready for a log search or alerting service.
- **Reading it:** `GET /admin/audit/security-events` and `/security-summary`, for super admins and compliance officers. Searching by address, IP or account is written to the admin action log.

**Known gap:** behind Vercel's proxy, `ip` is often the proxy's address, not the visitor's (see D-09). `forwardedFor` usually holds the visitor's address, but its first entry can be forged by the client. Pass the real address from Vercel in a signed header, or serve the API from `api.karevo.id`, to make `ip` trustworthy.

**Not decided yet:** how long to keep entries. Security logs are commonly kept for at least a year.

### D-39 · Two-factor sign-in for organisation staff · Decided 2026-12-21

Staff can turn on authenticator-app codes (TOTP), the same kind patients (D-01) and admins (D-23) use.

- **Turning it on** takes the password, then the first code from the app. Until that code is confirmed, sign-in doesn't change.
- **Signing in** with it on: the password answers `{ mfaRequired: true, challengeToken }` (a 5-minute token, `typ: "org_2fa"`) and no session; `POST /org/auth/2fa/verify` with the code starts the session. Each code works once.
- **Turning it off** takes the password and a current code, so someone using an unlocked, signed-in computer can't.
- **Lost phone:** an organisation admin resets a teammate's two-factor from Users, which also signs that person out everywhere. Resetting a password does not turn two-factor off.
- Every step goes to the security log (D-38) and to the organisation's Activity page.

Required for all staff since D-42, which also lets Karevo reset it for an organisation's only admin.
### D-40 · Record templates and an organisation's own format · Decided 2026-12-22

Organisations wanted to send records in familiar formats rather than one free-text box.

- **Built-in templates** (`src/modules/records/record-templates.ts`): medical record, general check-up, medical certificate, record release form, patient information form, lab result, prescription, vaccination and allergy record. Each has its own fields, grouped in sections, with required fields, choices and dates checked by the API. `GET /org/record-templates` lists them.
- **Stored with their labels.** The filled fields are kept as encrypted JSON with each label and section, so a record reads the same if its template changes later, and later custom templates can use the same storage. A plain-text copy is kept as the record's details, for data exports and older app versions.
- **Own format:** an organisation can attach its own PDF, JPG or PNG (up to 4 MB) to a record, alone or with a template. The type is read from the file's bytes, the bytes are encrypted at rest like verification documents (D-36), and downloads are always attachments, never rendered by our origin. An organisation opening a file needs the same visit or consent as for the record, and the download is recorded as an access.
- **New category, `clinical`** ("Clinical notes & forms") for consultations, check-ups and forms, which fit none of the existing categories. Patients share it like any other; `full` covers it.
- **Patients** see the record as a formatted document with the sending organisation's name. View only since 2026-12-21: the patient app has no download or print, attached files open in an in-app viewer, and records carry a watermark with the patient's name, Karevo ID and the time. A web page can't block screenshots, and the browser still receives what it shows.

Templates an organisation builds itself: D-41.

### D-41 · Templates an organisation builds itself · Decided 2026-12-21

An organisation admin can build record templates with their own sections and fields (text, long text, date, choice). Staff fill them in like the built-in ones (D-40), and records use the same encrypted storage.

- `GET /org/record-templates` returns the built-in templates, then the organisation's own, which have an `id` and the key `org:<id>`. Admins create, replace and delete them with `POST`, `PUT` and `DELETE /org/record-templates/:id`. Up to 30 templates, 40 fields each. Changes go to the organisation's activity log.
- **Another organisation's template can't be used or changed:** every lookup includes the signed-in member's organisation.
- **Changing or deleting a template never changes records already sent.** They keep their own copy of the labels.
- **A field's key comes from its section, label and kind.** If a field is renamed while a colleague has the form open, the upload is refused and they reload, rather than an answer being filed under a different question.
- **The summary is only the template's name.** Summaries aren't encrypted, and we can't know which custom fields are sensitive.

### D-42 · Two-factor sign-in is required for all organisation staff · Decided 2026-12-22

Staff open patient records, so a password alone isn't enough. Every organisation's staff must use authenticator codes (D-39).

- **Enforced by the API on every request.** A staff session without two-factor gets `403 TWO_FACTOR_REQUIRED` from every organisation route except `GET /org/me` and `POST /org/me/2fa/setup` and `/confirm` (marked `@AllowWithoutTwoFactor()`). Signing out and refreshing still work. So existing staff, new organisations and invited staff set it up right after their password, and can do nothing else first.
- **New phone:** turning it off (password and a current code) leaves the account able only to set it up again.
- **Lost phone:** an organisation admin resets a teammate (D-39). If the person has no admin to ask, usually because they are the only admin, a Karevo super admin resets it from the organisation's page: `POST /admin/orgs/:id/members/:memberId/reset-mfa` with a reason. It signs them out everywhere and goes to the admin audit log, the security log and the organisation's Activity page. Confirm who is asking through a contact we already hold before doing it.
- **Known gap:** someone who has a staff member's password before that person sets up two-factor could set it up first. The real person is then locked out and an admin resets it. The same password would have given full access before this change. Backup codes: D-43.

### D-43 · Backup codes for organisation staff · Decided 2026-12-22

With two-factor required (D-42), a lost phone shouldn't mean waiting for an admin.

- Turning two-factor on returns 10 one-time backup codes, shown once. They look like `7KQ2M-X9WHP`: 10 characters from 32 letters and digits without 0, 1, I or O, about 50 bits each. `POST /org/me/2fa/backup-codes` (password and a code) replaces them all. `GET /org/me/2fa` says how many are left.
- **Stored only as an HMAC** with `BLIND_INDEX_KEY` of the member and the code (`OrgBackupCode`). A copied database alone can't be used to try codes.
- **Where they work:** in place of the app code at sign-in (`/org/auth/2fa/verify`), to move to a new phone, and for new backup codes. Each works once, and sign-in stays limited to 5 tries in 15 minutes.
- **Using one** is logged (`backup_code_used` in the security log, and the organisation's Activity page), and the person is emailed with how many are left, in case it wasn't them. The dashboard then sends them to Account security to move to a new phone.
- Turning two-factor off and any reset delete the codes.

### D-44 · Support requests, announcements, terms versions and feature switches · Decided 2026-12-23

The super admin Support page used sample data. All four parts now work end to end (`src/modules/support/README.md`).

- **Support requests.** Patients (Settings, Help & support) and organisation staff (Help & support) send requests and reply in a thread. Ops / Support and super admins answer from the Support page. Subjects, messages and internal notes are **encrypted at rest**, since people describe health problems in them. The email sent on a reply says only that there is one, with a link: the reply itself never goes by email. Requesters see "Karevo support", not a staff member's name. Limits: 5 new requests an hour, at most 5 unresolved at once, 30 replies per 15 minutes.
- **Announcements.** Plain text, shown as a banner in the patient app, the organisation dashboard, or both, for 1 to 30 days or until ended. Each person can hide one on their device. Only super admins publish or end them.
- **Terms of Service and Privacy Policy versions.** A super admin publishes a version (document, audience, version, what changed, full text). The newest is current, and everyone in that audience who hasn't accepted it gets a prompt they can't dismiss: accept, or sign out. Every acceptance is kept (who, which version, when). New patients accept the current versions when they tick "I agree" at sign-up. Until a version is published, nobody is prompted and the app shows its built-in text. The prompt is in the apps; the API doesn't block other routes until it is accepted.
- **Feature switches** are on/off kill switches the API enforces: new patient sign-ups (email and Google), new organisation registrations, and new support requests. Off answers `503 FEATURE_PAUSED` with a message to try later. Only super admins flip them, and each change is audited. There are no percentage rollouts: none of these switches could use one.


### D-45 · Email and push alerts, new sign-in alerts and Sign in with Apple · Decided 2026-12-23

Before launch, patients only learned about a record request or a sign-in by opening the app. The Notifications switches were saved but nothing read them.

- **What alerts.** A record request from an organisation, and a sign-in from a browser the account hasn't used before. Each goes by email when Notifications > Email is on (default on) and as a push alert on each subscribed browser when Push is on (default on, but the browser must also allow notifications). They run in the background and never fail the request that raised them. A deactivated account gets none.
- **What they say.** The organisation's name and that it asked to see records, never the reason it gave: emails and lock screens aren't private, and the reason can hold health details. Sign-in alerts name the browser and system ("Chrome on Android") and the time in Nigeria.
- **New browser, not every sign-in.** Auto sign-out after 15 idle minutes means patients sign in often, so alerting on every sign-in would teach people to ignore alerts. Patient sign-ins set a long-lived random httpOnly cookie (`karevo_dev`, under /api/v1/auth only), and `KnownDevice` keeps its hash. A sign-in from a browser the account doesn't know alerts. An account's first browser never does: that covers sign-up and the first sign-in after this shipped. Clearing cookies, a private window or a newly installed app counts as a new browser.
- **Push** is Web Push with VAPID keys (`web-push`). The API only stores and calls the browsers' push services (Google, Mozilla, Apple, Microsoft), so a stored address can never make it call another host. Subscriptions the push service reports gone (404/410) are deleted; at most 10 per person are kept. On iPhones and iPads push needs iOS 16.4 or later and Karevo added to the Home Screen. Without VAPID keys push is off and the app says so.
- **SMS** has no provider, so the SMS switch is hidden in the app until one is connected. The saved setting is kept.
- **Sign in with Apple** works like Google sign-in: an Apple ID signs in to the account it made, and an email that already has an account is refused (409), never linked. The browser gets an ID token from Apple's popup; the API checks its signature against Apple's published keys, the issuer, our Services ID as audience, expiry, a verified email, and a one-time nonce it gave that browser in a 10-minute httpOnly cookie (`karevo_an`), so a token can't be replayed elsewhere. No client secret is needed. Apple sends the person's name only the first time; a "Hide My Email" account with no name is called "Karevo user". Accounts made with Apple and no password confirm sensitive changes with a fresh Apple sign-in (`appleIdToken`), as Google accounts do with `googleCode`. Emails to Hide My Email addresses only arrive once the sending domain is registered with Apple's private email relay.
- **Device names** now handle every iPhone browser (Chrome on iPhone used to show as Safari), apps that show web pages, and the installed Karevo app, and believe Chromium's client hints over the user agent.

### D-46 · The patient Feed: Karevo posts and health news · Decided 2026-12-23

Patients asked for a place to see Karevo's news and health news from Nigeria and beyond (`src/modules/feed/README.md`).

- **Karevo posts.** Super admins write them on the Support page (Feed tab): a title, plain text and an optional https link. A post can be saved as a draft, published, unpublished or deleted; each change is audited, and a deleted post's title stays in the audit log. Ops / Support can read them.
- **Health news** comes only from a fixed list of public bodies and established health desks: NAFDAC (public alerts and recalls), Nigeria Health Watch, Premium Times Health and Punch Healthwise for Nigeria; WHO Africa and UN News Health for the world. Adding a source is a code change, so nobody can point the Feed at a site that spreads rumours. NCDC, WHO's global newsroom, the Guardian and UNICEF Nigeria had no feed the API could read on this date.
- **The API reads the feeds**, not the browser: patients' devices never contact the news sites until someone opens a story, and the stories are plain text (no third-party images or HTML). Stories are kept in memory and refreshed in the background every 30 minutes; a source that fails keeps its last stories. Each feed is cut off at 2 MB and 15 seconds (some Nigerian sites take over 10 seconds to answer), and each source joins the list as it arrives; only the first request after a restart waits, for 5 seconds at most. DOCTYPEs are removed before parsing, and only http(s) links are kept. Stories over 45 days old are dropped, and a story dated more than 10 minutes ahead waits until its time, so a feed with the wrong clock can't pin its stories to the top.
- **Kill switch.** "Health news in the Feed" on the Support page's Feature switches hides all news at once; Karevo's posts still show.
- The app shows each story's source and says Karevo doesn't write or check the news, and that health advice should come from a clinic.

### D-47 · Keeping the API awake without keeping the database awake · Decided 2026-12-26

A free Render instance sleeps after 15 minutes without traffic and takes about a minute to wake. A free uptime monitor that calls the API every 5 minutes keeps it awake. But Neon's free plan has 100 compute hours a month and pauses the database after 5 minutes without queries. A database that never pauses uses about 186 hours a month, so it would be suspended mid-month. Anything that queries the database more often than every 5 minutes, all day, has to go.

- **`GET /api/v1/health/live`** answers `{ "status": "ok" }` without touching the database. Render's health check (every few seconds) and the uptime monitor use it. `GET /api/v1/health` still checks the database, for people and for spotting outages.
- **Data exports** used to look for queued exports every minute. Now they look once after a restart, within a minute of someone asking for an export, on the next minute again after a full batch of 10 or a failed run, and once an hour as a safety net. An export queued on another instance waits at most an hour.
- **Expired consents** are marked expired hourly instead of every 5 minutes. Organisations' access already ends at `expiresAt`, because every read checks it. The only visible change is that "Access for … expired" can reach the patient's activity up to an hour late.
- **The automatic NIN check** still runs every minute, but does nothing while NIN checks are manual. Before switching to an automatic provider, it needs the same wake-up pattern as exports.
- The first request after 5 quiet minutes waits a moment while Neon wakes. Prisma's longer transaction timeouts (`PrismaService`) already allow for that.
- On the free plan Render can still restart the instance at any time, and one service running all month uses about 744 of the 750 free hours in a workspace. A paid instance (D-31) never sleeps. These changes are still needed there, to stay inside Neon's free plan.
