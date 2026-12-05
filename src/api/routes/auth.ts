import { Router } from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { adminEmails, env } from '../../core/config.js';
import { User } from '../../core/models.js';
import { ah, ApiError } from '../middleware/errors.js';
import { hashToken, newRefreshToken, signAccessToken } from '../middleware/auth.js';

// Replace this module with your existing auth if you already have one;
// everything else only needs req.user = { id, role }.
export const authRouter = Router();
const limiter = rateLimit({ windowMs: 60_000, limit: 5, standardHeaders: true, legacyHeaders: false });

const nextMonth = () => { const d = new Date(); d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); return d; };

async function issueTokens(user: { _id: any; role: string }) {
  const refresh = newRefreshToken();
  await User.updateOne(
    { _id: user._id },
    { $push: { refreshTokens: { $each: [{ hash: refresh.hash, expiresAt: refresh.expiresAt }], $slice: -5 } } },
  );
  return { accessToken: signAccessToken({ id: String(user._id), role: user.role as any }), refreshToken: refresh.token };
}

const publicUser = (u: any) => ({ id: String(u._id), name: u.name, email: u.email, role: u.role, plan: u.plan, quota: u.interviewQuota });

authRouter.post('/signup', limiter, ah(async (req, res) => {
  const body = z.object({ name: z.string().min(1).max(80), email: z.string().email(), password: z.string().min(8).max(128) }).parse(req.body);
  if (await User.exists({ email: body.email.toLowerCase() })) throw new ApiError(409, 'EMAIL_TAKEN');
  const user = await User.create({
    name: body.name,
    email: body.email,
    passwordHash: await bcrypt.hash(body.password, 12),
    role: adminEmails.has(body.email.toLowerCase()) ? 'admin' : 'student',
    interviewQuota: { used: 0, limit: env.DEFAULT_MONTHLY_QUOTA, resetsAt: nextMonth() },
  });
  res.status(201).json({ ...(await issueTokens(user)), user: publicUser(user) });
}));

authRouter.post('/login', limiter, ah(async (req, res) => {
  const body = z.object({ email: z.string().email(), password: z.string() }).parse(req.body);
  const user = await User.findOne({ email: body.email.toLowerCase(), deletedAt: null });
  if (!user?.passwordHash || !(await bcrypt.compare(body.password, user.passwordHash))) throw new ApiError(401, 'BAD_CREDENTIALS');
  res.json({ ...(await issueTokens(user)), user: publicUser(user) });
}));

/** Rotating refresh: the old token is removed as the new one is issued. */
authRouter.post('/refresh', limiter, ah(async (req, res) => {
  const { refreshToken } = z.object({ refreshToken: z.string().min(20) }).parse(req.body);
  const hash = hashToken(refreshToken);
  const user = await User.findOneAndUpdate(
    { refreshTokens: { $elemMatch: { hash, expiresAt: { $gt: new Date() } } }, deletedAt: null },
    { $pull: { refreshTokens: { hash } } },
    { new: true },
  );
  if (!user) throw new ApiError(401, 'BAD_REFRESH_TOKEN');
  res.json(await issueTokens(user));
}));

authRouter.post('/logout', ah(async (req, res) => {
  const { refreshToken } = z.object({ refreshToken: z.string() }).parse(req.body);
  const hash = hashToken(refreshToken);
  await User.updateOne({ 'refreshTokens.hash': hash }, { $pull: { refreshTokens: { hash } } });
  res.sendStatus(204);
}));
