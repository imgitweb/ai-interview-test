const personaConfig = {
  name: "Cara",
  avatarId: "...",
  voiceId: "COPIED_VOICE_ID",
  llmId: "...",
  systemPrompt: "..."
}; process.env.APP_NAME ??= 'worker';
import { connectDb } from '../core/db.js';
import { logger } from '../core/logger.js';
import { Interview } from '../core/models.js';
import { enqueue, onJobFinalFailure, startWorker } from '../core/queue.js';
import { transition } from '../core/state.js';
import { cvSummarize } from './jobs/cvSummarize.js';
import { generateFeedback } from './jobs/feedback.js';
import { cleanupRecordings, deleteUserData, reapStuckSessions, reconcile } from './jobs/maintenance.js';

await connectDb();

onJobFinalFailure(async (type, payload) => {
  if (type === 'feedback.generate') {
    await transition(payload.interviewId, 'processing', 'failed', { failureReason: 'report_failed' });
  }
  if (type === 'cv.summarize') {
    await Interview.updateOne({ _id: payload.interviewId }, { $set: { cvStatus: 'failed' } });
  }
});

const stop = startWorker(
  {
    'cv.summarize': cvSummarize,
    'feedback.generate': generateFeedback,
    'interview.reconcile': reconcile,
    'recording.cleanup': cleanupRecordings,
    'user.delete': deleteUserData,
  },
  4,
);

// Simple schedulers (one worker process; dedupeKey keeps them single anyway).
setInterval(() => reapStuckSessions().catch((err) => logger.error({ err }, 'reaper failed')), 60_000);
const nightly = async () => {
  const day = new Date().toISOString().slice(0, 10);
  await enqueue('interview.reconcile', {}, { dedupeKey: `reconcile:${day}` });
  await enqueue('recording.cleanup', {}, { dedupeKey: `cleanup:${day}` });
};
void nightly();
setInterval(() => nightly().catch((err) => logger.error({ err }, 'nightly enqueue failed')), 3600_000);

logger.info('worker started');
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { stop(); setTimeout(() => process.exit(0), 2000); });
