// Small helpers shared by every route module.
export class HttpError extends Error {
  constructor(status, msg, code) { super(msg); this.status = status; if (code) this.code = code; }
}
// Lets async route handlers pass their errors to Express 4's error handler.
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
export const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
