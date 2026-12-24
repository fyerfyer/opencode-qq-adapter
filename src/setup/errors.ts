export class SetupError extends Error {
  readonly code: "exists" | "invalid" | "write" | "docker" | "port" | "cancelled" | "unsupported";

  constructor(code: SetupError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SetupError";
    this.code = code;
  }
}
