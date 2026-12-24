export class OpenCodeResourceError extends Error {
  readonly code: string;
  readonly details: string[];

  constructor(code: string, message: string, details: string[] = []) {
    super(message);
    this.name = "OpenCodeResourceError";
    this.code = code;
    this.details = details;
  }
}
