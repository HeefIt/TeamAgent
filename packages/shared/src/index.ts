export const ERROR_CODES = [
  'INACCESSIBLE',
  'UNAUTHENTICATED',
  'MUST_CHANGE_PASSWORD',
  'TOTP_REQUIRED',
  'BASELINE_CONTROLLED',
  'STALE_VERSION',
  'OPERATION_CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'VALIDATION',
  'INVALID_OWNER',
  'INVALID_STATE',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ROLES = ['admin', 'team_manager', 'business'] as const;
export type Role = (typeof ROLES)[number];
