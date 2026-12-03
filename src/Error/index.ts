/**
 * Why an operation failed, so a caller can decide whether to retry:
 * - `NOT_CONNECTED`: the session is not connected right now (retry later)
 * - `NOT_ON_WHATSAPP`: the number has no WhatsApp account (don't retry)
 * - `INVALID_NUMBER`: the number/jid is malformed (don't retry)
 * - `RATE_LIMITED`: WhatsApp refused because of too many messages (retry later, slower)
 * - `MEDIA_FETCH_FAILED`: the media (URL or upload) could not be read
 * - `LOGGED_OUT`: the session is logged out and needs a new login (don't retry)
 * - `UNKNOWN`: anything else
 */
export type AutoWAErrorCode =
  | "NOT_CONNECTED"
  | "NOT_ON_WHATSAPP"
  | "INVALID_NUMBER"
  | "RATE_LIMITED"
  | "MEDIA_FETCH_FAILED"
  | "LOGGED_OUT"
  | "UNKNOWN";

const RETRYABLE: AutoWAErrorCode[] = ["NOT_CONNECTED", "RATE_LIMITED", "UNKNOWN"];

export class AutoWAError extends Error {
  public readonly code: AutoWAErrorCode;

  constructor(message: string, code: AutoWAErrorCode = "UNKNOWN") {
    super(message);
    this.name = "AutoWAError";
    this.code = code;
    Object.setPrototypeOf(this, AutoWAError.prototype);
  }

  /** Whether sending again later can succeed. */
  get retryable() {
    return RETRYABLE.includes(this.code);
  }

  static isAutoWAError(error: any): error is AutoWAError {
    return error instanceof AutoWAError;
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
    Object.setPrototypeOf(this, ValidationError.prototype);
  }

  static isValidationError(error: any): error is ValidationError {
    return error instanceof ValidationError;
  }
}
