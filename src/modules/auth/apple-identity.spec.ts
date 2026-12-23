import { ConfigService } from '@nestjs/config';
import { createHash, generateKeyPairSync, KeyObject, sign } from 'crypto';
import { AppException } from '../../common/errors/app.exception';
import { AppleIdentityService, appleDisplayName } from './apple-identity';

const CLIENT_ID = 'id.karevo.web';
const NONCE = 'nonce-from-this-browser-0123456789abcdef';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'apple-key-1', alg: 'RS256', use: 'sig' };

const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

function token(claims: Record<string, unknown>, opts: { kid?: string; key?: KeyObject; alg?: string } = {}): string {
  const header = part({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'apple-key-1' });
  const body = part(claims);
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${body}`), opts.key ?? privateKey).toString('base64url');
  return `${header}.${body}.${signature}`;
}

const claims = (overrides: Record<string, unknown> = {}) => ({
  iss: 'https://appleid.apple.com',
  aud: CLIENT_ID,
  exp: now() + 600,
  iat: now(),
  sub: '001234.0a1b2c3d4e5f.1234',
  email: 'Ada@Example.com',
  email_verified: 'true',
  nonce: NONCE,
  ...overrides,
});

/** `null`: Apple sign-in not set up. */
function service(clientId: string | null = CLIENT_ID) {
  const apple = new AppleIdentityService(new ConfigService({ APPLE_CLIENT_ID: clientId ?? undefined }) as never);
  const fetchKeys = jest
    .spyOn(apple as unknown as { fetchKeys: () => Promise<unknown[]> }, 'fetchKeys')
    .mockResolvedValue([jwk]);
  return { apple, fetchKeys };
}

async function statusOf(p: Promise<unknown>): Promise<number> {
  const err = await p.then(() => null, (e: unknown) => e);
  if (!(err instanceof AppException)) throw new Error(`expected an AppException, got ${String(err)}`);
  return err.getStatus();
}

describe('AppleIdentityService', () => {
  it("accepts a token Apple signed for Karevo, with this browser's nonce", async () => {
    const { apple } = service();
    await expect(apple.identityFromToken(token(claims()), NONCE)).resolves.toEqual({
      sub: '001234.0a1b2c3d4e5f.1234',
      email: 'ada@example.com',
      privateEmail: false,
    });
  });

  it('accepts the nonce as its SHA-256, and notes a Hide My Email address', async () => {
    const { apple } = service();
    const hashed = createHash('sha256').update(NONCE).digest('hex');
    const identity = await apple.identityFromToken(
      token(claims({ nonce: hashed, email: 'x7k2m9abcd@privaterelay.appleid.com', is_private_email: 'true' })),
      NONCE,
    );
    expect(identity.privateEmail).toBe(true);
  });

  it.each([
    ["another app's token", claims({ aud: 'com.someone.else' })],
    ['another issuer', claims({ iss: 'https://appleid.example.com' })],
    ['an expired token', claims({ exp: now() - 120 })],
    ['a token from the future', claims({ iat: now() + 3600 })],
    ['a different nonce', claims({ nonce: 'someone-elses-nonce' })],
    ['no email', claims({ email: undefined })],
    ['no subject', claims({ sub: '' })],
  ])('refuses %s (401)', async (_label, c) => {
    const { apple } = service();
    expect(await statusOf(apple.identityFromToken(token(c), NONCE))).toBe(401);
  });

  it("refuses a token when this browser has no nonce (cookie missing or spent)", async () => {
    const { apple } = service();
    expect(await statusOf(apple.identityFromToken(token(claims()), undefined))).toBe(401);
  });

  it('refuses a token signed with any other key, an unknown key id, or no signature', async () => {
    const { apple } = service();
    expect(await statusOf(apple.identityFromToken(token(claims(), { key: otherKey }), NONCE))).toBe(401);
    expect(await statusOf(apple.identityFromToken(token(claims(), { kid: 'not-apples' }), NONCE))).toBe(401);
    const [h, b] = token(claims(), { alg: 'none' }).split('.');
    expect(await statusOf(apple.identityFromToken(`${h}.${b}.`, NONCE))).toBe(401);
    expect(await statusOf(apple.identityFromToken('not-a-token', NONCE))).toBe(401);
  });

  it("refuses an Apple ID whose email isn't verified", async () => {
    const { apple } = service();
    expect(await statusOf(apple.identityFromToken(token(claims({ email_verified: 'false' })), NONCE))).toBe(401);
  });

  it('answers 503 while Apple sign-in is not set up', async () => {
    const { apple, fetchKeys } = service(null);
    expect(await statusOf(apple.identityFromToken(token(claims()), NONCE))).toBe(503);
    expect(fetchKeys).not.toHaveBeenCalled();
  });

  it("keeps Apple's keys for an hour instead of fetching them for every sign-in", async () => {
    const { apple, fetchKeys } = service();
    await apple.identityFromToken(token(claims()), NONCE);
    await apple.identityFromToken(token(claims()), NONCE);
    expect(fetchKeys).toHaveBeenCalledTimes(1);
  });
});

describe('appleDisplayName', () => {
  const identity = (email: string, privateEmail = false) => ({ sub: 's', email, privateEmail });

  it('uses the name Apple gave on the first sign-in', () => {
    expect(appleDisplayName({ firstName: ' Chidi ', lastName: 'Okeke' }, identity('c@example.com'))).toBe('Chidi Okeke');
  });

  it('never uses the random letters of a Hide My Email address', () => {
    expect(appleDisplayName(undefined, identity('x7k2m9abcd@privaterelay.appleid.com', true))).toBe('Karevo user');
  });

  it("falls back to the email's first part for a real address", () => {
    expect(appleDisplayName({}, identity('ada.obi@example.com'))).toBe('ada.obi');
  });
});
