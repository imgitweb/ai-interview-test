import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../core/config.js';
import { User } from '../../core/models.js';
import { ApiError } from './errors.js';

export interface AuthUser { id: string; role: 'student' | 'admin' }
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express { interface Request { user?: AuthUser } }
}

export function signAccessToken(user: AuthUser) {
  return jwt.sign({ sub: user.id, role: user.role }, env.JWT_ACCESS_SECRET, { expiresIn: env.ACCESS_TOKEN_TTL as any });
}

export function newRefreshToken() {
  const token = crypto.randomBytes(48).toString('base64url');
  return { token, hash: hashToken(token), expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 864e5) };
}
export const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(new ApiError(401, 'UNAUTHENTICATED'));
  try {
    const payload = jwt.verify(token, env.JWT_ACCESS_SECRET) as jwt.JwtPayload;
    req.user = { id: String(payload.sub), role: payload.role };
    next();
  } catch {
    next(new ApiError(401, 'TOKEN_EXPIRED'));
  }
}

export function requireAdmin(req: Request, _res: Response, next: NextFunction) {
  if (req.user?.role !== 'admin') return next(new ApiError(403, 'FORBIDDEN'));
  next();
}

/**
 * Testing mode (AUTH_MODE=none): no login screen. The app generates a random
 * UUID on first launch, stores it, and sends it as `x-device-id` on every call.
 * A guest user is created for that device the first time we see it, so each
 * tester still sees only their own interviews.
 */
const DEVICE_ID = /^[A-Za-z0-9-]{16,64}$/;
const nextMonth = () => { const d = new Date(); d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); return d; };

export async function requireDevice(req: Request, _res: Response, next: NextFunction) {
  try {
    const deviceId = req.get('x-device-id') ?? '';
    if (!DEVICE_ID.test(deviceId)) return next(new ApiError(401, 'DEVICE_ID_REQUIRED', 'Send a random UUID in the x-device-id header'));
    const user = await User.findOneAndUpdate(
      { deviceId },
      { $setOnInsert: { deviceId, name: 'Guest', role: 'student', interviewQuota: { used: 0, limit: env.DEFAULT_MONTHLY_QUOTA, resetsAt: nextMonth() } } },
      { upsert: true, new: true },
    ).select('_id role deletedAt');
    if (user.deletedAt) return next(new ApiError(401, 'DEVICE_DELETED'));
    req.user = { id: String(user._id), role: user.role as AuthUser['role'] };
    next();
  } catch (err) {
    next(err);
  }
}

/** Picks the student auth for the current AUTH_MODE. */
export const requireStudent = env.AUTH_MODE === 'none' ? requireDevice : requireAuth;

/** Admin routes: `x-admin-key` header (works in both auth modes). */
export function requireAdminKey(req: Request, _res: Response, next: NextFunction) {
  const got = Buffer.from(req.get('x-admin-key') ?? '');
  const want = Buffer.from(env.ADMIN_KEY);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return next(new ApiError(401, 'BAD_ADMIN_KEY'));
  next();
}

/** Agent -> API calls. Constant-time comparison of the shared secret. */
export function requireInternal(req: Request, _res: Response, next: NextFunction) {
  const got = Buffer.from(req.get('x-internal-key') ?? '');
  const want = Buffer.from(env.INTERNAL_KEY);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return next(new ApiError(401, 'BAD_INTERNAL_KEY'));
  next();
}
