// Safe request-domain failures. Diagnostics belong in the route's server log,
// never in a class-1 response.
export class RequestError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "RequestError";
    this.code = code;
    this.status = status;
  }
}

export function refuse(code, message, status) {
  throw new RequestError(code, message, status);
}

export function requireObject(value, allowed, required = allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((k) => !allowed.includes(k)) || required.some((k) => !Object.hasOwn(value, k))) {
    refuse("invalid_input", "Invalid request input");
  }
}

export function requireString(value, max = 8192) {
  if (typeof value !== "string" || !value || value.length > max || value.includes("\0")) refuse("invalid_input", "Invalid request input");
}
