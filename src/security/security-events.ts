/** Whose account an event is about. `system` is for requests with no account yet. */
export type SecurityRealm = 'patient' | 'org' | 'admin' | 'system';

/** `failure`: someone got something wrong. `blocked`: Karevo stopped it (a limit, a revoked session). */
export type SecurityOutcome = 'success' | 'failure' | 'blocked';

/**
 * Every event the security log records (docs/DECISIONS.md, D-38). Names are
 * stable: dashboards and alerts filter on them.
 */
export const SECURITY_EVENTS = [
  'account_created',
  'sign_in',
  'sign_in_failed',
  'mfa_failed',
  'email_code_failed',
  'sign_out',
  'session_ended',
  'session_reuse_detected',
  'session_idle_timeout',
  'password_reset_requested',
  'password_reset_completed',
  'password_reset_failed',
  'password_changed',
  'reauth_failed',
  'mfa_enabled',
  'mfa_disabled',
  'backup_code_used',
  'backup_codes_created',
  'pin_changed',
  'pin_locked',
  'email_confirmed',
  'profile_changed',
  'account_deactivated',
  'rate_limited',
  'access_denied',
] as const;

export type SecurityEventName = (typeof SECURITY_EVENTS)[number];

type Mapped = { event: SecurityEventName; outcome: SecurityOutcome; reason?: string };

const PATIENT_ACTIVITY: Record<string, Mapped> = {
  'Account created': { event: 'account_created', outcome: 'success', reason: 'password' },
  'Account created with Google': { event: 'account_created', outcome: 'success', reason: 'google' },
  'Signed in': { event: 'sign_in', outcome: 'success', reason: 'password' },
  'Signed in with Google': { event: 'sign_in', outcome: 'success', reason: 'google' },
  'Failed sign-in attempt': { event: 'sign_in_failed', outcome: 'failure', reason: 'wrong_password_or_deactivated' },
  'Failed 2FA sign-in attempt': { event: 'mfa_failed', outcome: 'failure' },
  'Signed out': { event: 'sign_out', outcome: 'success' },
  'Signed out after inactivity': { event: 'session_idle_timeout', outcome: 'blocked' },
  'Session ended: refresh token reuse detected': { event: 'session_reuse_detected', outcome: 'blocked' },
  'Signed out other sessions': { event: 'session_ended', outcome: 'success', reason: 'other_sessions' },
  'Password reset': { event: 'password_reset_completed', outcome: 'success' },
  'Password changed': { event: 'password_changed', outcome: 'success' },
  'Password set': { event: 'password_changed', outcome: 'success', reason: 'first_password' },
  '2FA enabled': { event: 'mfa_enabled', outcome: 'success' },
  '2FA disabled': { event: 'mfa_disabled', outcome: 'success' },
  'PIN changed': { event: 'pin_changed', outcome: 'success' },
  'PIN locked after 5 failed attempts': { event: 'pin_locked', outcome: 'blocked' },
  'Email address confirmed': { event: 'email_confirmed', outcome: 'success' },
  'Profile updated': { event: 'profile_changed', outcome: 'success' },
  'Account deactivated': { event: 'account_deactivated', outcome: 'success' },
};

/**
 * Patient security events are already written to their own activity list
 * (ActivityService). This maps those entries onto the security log, so the
 * two never disagree. Entries not listed are not security events.
 */
export function fromPatientActivity(event: string): Mapped | null {
  if (event.startsWith('Device removed: ')) return { event: 'session_ended', outcome: 'success', reason: 'device_removed' };
  return PATIENT_ACTIVITY[event] ?? null;
}
