import express, { Router } from 'express';
import { EgressStatus } from 'livekit-server-sdk';
import { env } from '../../core/config.js';
import { webhookReceiver } from '../../core/livekit.js';
import { logger } from '../../core/logger.js';
import { Interview, WebhookEvent } from '../../core/models.js';
import { enqueue } from '../../core/queue.js';
import { transition } from '../../core/state.js';
import { ah } from '../middleware/errors.js';

export const webhooksRouter = Router();

// Mounted BEFORE express.json(): signature check needs the raw body.
webhooksRouter.post('/livekit', express.raw({ type: '*/*', limit: '1mb' }), ah(async (req, res) => {
  let event;
  try {
    event = await webhookReceiver.receive(req.body.toString(), req.get('Authorization'));
  } catch {
    return res.sendStatus(401);
  }

  // De-duplicate: LiveKit retries webhooks.
  if (event.id) {
    try { await WebhookEvent.create({ eventId: event.id, type: event.event, roomName: event.room?.name }); }
    catch (err: any) { if (err?.code === 11000) return res.sendStatus(200); throw err; }
  }

  const roomName = event.room?.name ?? event.egressInfo?.roomName;
  if (!roomName?.startsWith('int_')) return res.sendStatus(200);
  const iv = await Interview.findOne({ roomName }).select('_id status startedAt').lean();
  if (!iv) { logger.warn({ roomName, type: event.event }, 'webhook for unknown room'); return res.sendStatus(200); }
  const id = String(iv._id);

  switch (event.event) {
    case 'egress_ended': {
      const info = event.egressInfo!;
      const file = info.fileResults?.[0];
      const status = EgressStatus[info.status] ?? String(info.status);
      await Interview.updateOne({ _id: id }, {
        $set: {
          recordingKey: file?.filename,
          recordingStatus: status,
          recordingExpiresAt: new Date(Date.now() + env.RECORDING_RETENTION_DAYS * 864e5),
        },
      });
      if (status !== 'EGRESS_COMPLETE') logger.error({ id, status, error: info.error }, 'recording failed');
      break;
    }
    case 'room_finished': {
      const endedAt = new Date();
      const durationSec = iv.startedAt ? Math.round((endedAt.getTime() - new Date(iv.startedAt).getTime()) / 1000) : 0;
      if (iv.status === 'starting') {
        // Agent never joined.
        await transition(id, 'starting', 'failed', { endedAt, durationSec, failureReason: 'agent_never_joined' });
      } else if (durationSec < 60) {
        await transition(id, ['live'], 'failed', { endedAt, durationSec, failureReason: 'too_short' });
      } else {
        const moved = await transition(id, ['live'], 'processing', { endedAt, durationSec });
        if (moved) await enqueue('feedback.generate', { interviewId: id }, { dedupeKey: `feedback:${id}` });
      }
      break;
    }
    default:
      break;
  }
  res.sendStatus(200);
}));
