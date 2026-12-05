import { Router } from 'express';
import { z } from 'zod';
import { Interview, Job, Usage } from '../../core/models.js';
import { enqueue } from '../../core/queue.js';
import { ah, ApiError } from '../middleware/errors.js';

export const adminRouter = Router();

adminRouter.get('/sessions/live', ah(async (_req, res) => {
  const items = await Interview.find({ status: { $in: ['starting', 'live'] } })
    .select('userId role level status startedAt lastHeartbeatAt roomName').lean();
  res.json({ items });
}));

adminRouter.get('/usage', ah(async (req, res) => {
  const { from, to } = z.object({ from: z.string(), to: z.string() }).parse(req.query);
  const rows = await Usage.aggregate([
    { $match: { day: { $gte: from, $lte: to } } },
    { $group: { _id: '$day', interviews: { $sum: 1 }, minutes: { $sum: '$roomMinutes' }, costUsd: { $sum: '$estimatedCostUsd' } } },
    { $sort: { _id: 1 } },
  ]);
  res.json({ rows });
}));

adminRouter.get('/jobs/failed', ah(async (_req, res) => {
  res.json({ items: await Job.find({ status: 'failed' }).sort({ updatedAt: -1 }).limit(100).lean() });
}));

adminRouter.post('/interviews/:id/retry-feedback', ah(async (req, res) => {
  const iv = await Interview.findById(req.params.id);
  if (!iv) throw new ApiError(404, 'NOT_FOUND');
  await Interview.updateOne({ _id: iv._id }, { $set: { status: 'processing', feedbackReady: false }, $unset: { failureReason: 1 } });
  await enqueue('feedback.generate', { interviewId: String(iv._id), force: true });
  res.sendStatus(202);
}));
