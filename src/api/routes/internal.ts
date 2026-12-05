import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { Interview, Turn } from '../../core/models.js';
import { transition } from '../../core/state.js';
import { ah } from '../middleware/errors.js';

// Agent -> API only. Bound to localhost in Nginx and protected by x-internal-key.
export const internalRouter = Router();

const turnBody = z.object({
  interviewId: z.string().length(24),
  seq: z.number().int().min(0),
  speaker: z.enum(['user', 'assistant']),
  text: z.string().min(1).max(5000),
  startedAt: z.coerce.date().optional(),
  endedAt: z.coerce.date().optional(),
});

// POST /internal/turns  (single turn or a batch, duplicates ignored)
internalRouter.post('/turns', ah(async (req, res) => {
  const turns = z.union([turnBody, z.array(turnBody).max(50)]).parse(req.body);
  const list = Array.isArray(turns) ? turns : [turns];
  if (list.length) {
    await Turn.bulkWrite(
      list.map((t) => ({
        updateOne: {
          filter: { interviewId: new Types.ObjectId(t.interviewId), seq: t.seq },
          update: { $setOnInsert: { ...t, interviewId: new Types.ObjectId(t.interviewId) } },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }
  res.sendStatus(204);
}));

// POST /internal/sessions/:id/heartbeat
internalRouter.post('/sessions/:id/heartbeat', ah(async (req, res) => {
  const { state } = z.object({ state: z.enum(['joined', 'alive', 'ending']) }).parse(req.body);
  const now = new Date();
  if (state === 'joined') await transition(req.params.id, 'starting', 'live', { agentJoinedAt: now, lastHeartbeatAt: now });
  await Interview.updateOne({ _id: req.params.id }, { $set: { lastHeartbeatAt: now } });
  res.sendStatus(204);
}));
