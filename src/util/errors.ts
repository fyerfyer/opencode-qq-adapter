/** Raised when a maintenance gate rejects an operation because runs/plugins are busy. */
export class MaintenanceBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaintenanceBusyError";
  }
}
