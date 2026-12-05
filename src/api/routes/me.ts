import { Router } from 'express';
import { z } from 'zod';
import { User } from '../../core/models.js';
import { enqueue } from '../../core/queue.js';
import { ah, ApiError } from '../middleware/errors.js';

export const meRouter = Router();

meRouter.get('/', ah(async (req, res) => {
  const user = await User.findOne({ _id: req.user!.id, deletedAt: null }).lean();
  if (!user) throw new ApiError(404, 'NOT_FOUND');
  res.json({
    user: { id: String(user._id), name: user.name, email: user.email ?? null, role: user.role, plan: user.plan },
    quota: user.interviewQuota,
  });
}));

meRouter.post('/push-token', ah(async (req, res) => {
  const body = z.object({ token: z.string().min(10), platform: z.enum(['ios', 'android']) }).parse(req.body);
  await User.updateOne({ _id: req.user!.id }, { $pull: { pushTokens: { token: body.token } } });
  await User.updateOne({ _id: req.user!.id }, { $push: { pushTokens: { $each: [body], $slice: -5 } } });
  res.sendStatus(204);
}));

/** DPDP: account deletion. Data removal runs in the worker. */
meRouter.delete('/', ah(async (req, res) => {
  // Unsetting deviceId lets the same phone start fresh as a new guest in testing mode.
  await User.updateOne({ _id: req.user!.id }, { $set: { deletedAt: new Date(), refreshTokens: [] }, $unset: { deviceId: 1 } });
  await enqueue('user.delete', { userId: req.user!.id }, { dedupeKey: `user.delete:${req.user!.id}` });
  res.sendStatus(202);
}));
