import { logger } from '../../core/logger.js';
import { Feedback, Interview, Turn, Usage, User } from '../../core/models.js';
import { enqueue } from '../../core/queue.js';
import { transition } from '../../core/state.js';
import { deleteRecording } from '../../core/storage.js';

/** Every minute: fail sessions whose agent never joined or went silent. */
export async function reapStuckSessions() {
  const now = Date.now();
  const neverJoined = await Interview.find({ status: 'starting', startedAt: { $lt: new Date(now - 90_000) } }).select('_id').lean();
  for (const iv of neverJoined) await transition(String(iv._id), 'starting', 'failed', { failureReason: 'agent_never_joined' });

  // Heartbeat every 30 s; 3 minutes of silence while live means the agent died.
  // room_finished normally moves these to processing; this catches lost webhooks.
  const silent = await Interview.find({ status: 'live', lastHeartbeatAt: { $lt: new Date(now - 180_000) } }).select('_id startedAt').lean();
  for (const iv of silent) {
    const moved = await transition(String(iv._id), 'live', 'processing', {
      endedAt: new Date(),
      durationSec: iv.startedAt ? Math.round((now - new Date(iv.startedAt).getTime()) / 1000) : 0,
      failureReason: 'heartbeat_lost',
    });
    if (moved) await enqueue('feedback.generate', { interviewId: String(iv._id) }, { dedupeKey: `feedback:${iv._id}` });
  }
}

/** Nightly: flag data problems the guide asks us to watch. */
export async function reconcile() {
  const dayAgo = new Date(Date.now() - 864e5);
  const noRecording = await Interview.countDocuments({ status: 'completed', endedAt: { $lt: dayAgo }, recordingKey: null });
  const stuckProcessing = await Interview.find({ status: 'processing', endedAt: { $lt: new Date(Date.now() - 3600_000) } }).select('_id').lean();
  for (const iv of stuckProcessing) await enqueue('feedback.generate', { interviewId: String(iv._id) }, { dedupeKey: `feedback-retry:${iv._id}:${new Date().toISOString().slice(0, 10)}` });
  logger.warn({ noRecording, stuckProcessing: stuckProcessing.length }, 'reconcile summary');
}

/** Nightly: delete expired recordings (back-up to the Spaces lifecycle rule). */
export async function cleanupRecordings() {
  const expired = await Interview.find({ recordingExpiresAt: { $lt: new Date() }, recordingKey: { $ne: null } }).select('_id recordingKey').limit(500).lean();
  for (const iv of expired) {
    await deleteRecording(iv.recordingKey!);
    await Interview.updateOne({ _id: iv._id }, { $set: { recordingKey: null, recordingStatus: 'DELETED' } });
  }
}

/** DPDP account deletion. */
export async function deleteUserData({ userId }: { userId: string }) {
  const interviews = await Interview.find({ userId }).select('_id recordingKey').lean();
  const ids = interviews.map((i) => i._id);
  for (const iv of interviews) if (iv.recordingKey) await deleteRecording(iv.recordingKey);
  await Promise.all([
    Turn.deleteMany({ interviewId: { $in: ids } }),
    Feedback.deleteMany({ interviewId: { $in: ids } }),
    Usage.updateMany({ interviewId: { $in: ids } }, { $set: { userId: null } }), // keep anonymous cost rows
  ]);
  await Interview.deleteMany({ userId });
  await User.updateOne({ _id: userId }, { $set: { name: 'Deleted user', pushTokens: [] }, $unset: { email: 1, passwordHash: 1 } });
}
