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
  twoFactorEnabled: boolean;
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
    twoFactorEnabled: u.twoFactorEnabled,
    createdAt: u.createdAt.toISOString(),
  };
}
