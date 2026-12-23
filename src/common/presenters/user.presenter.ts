import { NinStatus, User } from '@prisma/client';
import { CryptoService } from '../../crypto/crypto.service';

/** `User` as the API returns it. The NIN is always masked here. */
export interface UserView {
  id: string;
  karevoId: string;
  name: string;
  email: string;
  /** Masked; null when the user signed up without a NIN */
  nin: string | null;
  ninStatus: NinStatus;
  /** Preset avatar id (e.g. "av-07"), or null to show initials */
  avatar: string | null;
  twoFactorEnabled: boolean;
  /**
   * False for an account made with Google that hasn't set a password. Sensitive
   * changes then take `googleCode` (a fresh Google sign-in) instead of a password.
   */
  hasPassword: boolean;
  /**
   * The provider the account was made with, or null for an email account. With
   * no password, sensitive changes are confirmed with it: `googleCode` or `appleIdToken`.
   */
  provider: 'google' | 'apple' | null;
  createdAt: string;
}

export function toUserView(u: User): UserView {
  return {
    id: u.id,
    karevoId: u.karevoId,
    name: u.name,
    email: u.email,
    nin: u.ninLast4 ? CryptoService.maskNin(u.ninLast4) : null,
    ninStatus: u.ninStatus,
    avatar: u.avatar,
    twoFactorEnabled: u.twoFactorEnabled,
    hasPassword: u.hasPassword,
    provider: u.appleSub ? 'apple' : u.googleSub ? 'google' : null,
    createdAt: u.createdAt.toISOString(),
  };
}
