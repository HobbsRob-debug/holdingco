/** An error whose message is safe to show to the user. */
export class UserError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'UserError';
    this.status = status;
  }
}

export class ForbiddenError extends UserError {
  constructor(message = 'You do not have permission to do that') {
    super(message, 403);
  }
}
