/** Archive errors with an HTTP status; app.ts maps them to `{ ok: false, error }`. */
export class ArchiveError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = new.target.name;
  }
}

/** A write conflicts with the current state, e.g. superseding an already superseded event. */
export class ArchiveConflictError extends ArchiveError {
  constructor(message: string) {
    super(message, 409);
  }
}

/** A referenced event (or other row) does not exist. */
export class ArchiveNotFoundError extends ArchiveError {
  constructor(message: string) {
    super(message, 404);
  }
}

/** The input is well-formed JSON but violates an archive rule. */
export class ArchiveValidationError extends ArchiveError {
  constructor(message: string) {
    super(message, 400);
  }
}

export function isArchiveError(error: unknown): error is ArchiveError {
  return error instanceof ArchiveError;
}

/** The caller is authenticated but this server's policy does not allow the write. */
export class ArchiveForbiddenError extends ArchiveError {
  constructor(message: string) {
    super(message, 403);
  }
}
