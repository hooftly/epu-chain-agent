/** Error codes the App reports to the UI, CLI and agents. Messages never include Secrets. */
export type ErrorCode =
  | "ChainIdMismatch"
  | "UnavailableOnChain"
  | "UnknownProfile"
  | "InvalidProfile"
  | "Sealed"
  | "Locked"
  | "WrongPassword"
  | "EmptyPassword"
  | "KeystoreExists"
  | "Unauthorized"
  | "Forbidden"
  | "NonClassicRouting"
  | "TypedDataRequired"
  | "UnknownCall"
  | "PolicyRefused"
  | "Expired"
  | "UpstreamError"
  | "BadRequest";

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly detail: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.detail = detail;
  }
}

export function isAppError(e: unknown, code?: ErrorCode): e is AppError {
  return e instanceof AppError && (code === undefined || e.code === code);
}
