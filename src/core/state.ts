import { Interview, User, type InterviewStatus } from './models.js';

/** Allowed state transitions. Anything else is rejected. */
const ALLOWED: Record<InterviewStatus, InterviewStatus[]> = {
  draft: ['ready', 'cancelled'],
  ready: ['starting', 'cancelled'],
  starting: ['live', 'failed', 'processing'],
  live: ['processing', 'failed'],
  processing: ['completed', 'failed'],
  completed: [],
  failed: [],
  cancelled: [],
};

/**
 * Atomic, race-safe transition. Returns the updated document, or null if the
 * interview was not in one of the `from` states (someone else moved it first).
 */
export async function transition(
  interviewId: string,
  from: InterviewStatus | InterviewStatus[],
  to: InterviewStatus,
  extra: Record<string, unknown> = {},
) {
  const froms = Array.isArray(from) ? from : [from];
  for (const f of froms) {
    if (!ALLOWED[f].includes(to)) throw new Error(`illegal transition ${f} -> ${to}`);
  }
  const updated = await Interview.findOneAndUpdate(
    { _id: interviewId, status: { $in: froms } },
    { $set: { status: to, ...extra } },
    { new: true },
  );
  if (updated && (to === 'failed' || to === 'cancelled')) await refundQuota(interviewId);
  return updated;
}

/** Give the student their interview back, once. */
export async function refundQuota(interviewId: string) {
  const iv = await Interview.findOneAndUpdate(
    { _id: interviewId, quotaRefunded: false },
    { $set: { quotaRefunded: true } },
    { new: true },
  );
  if (iv) await User.updateOne({ _id: iv.userId, 'interviewQuota.used': { $gt: 0 } }, { $inc: { 'interviewQuota.used': -1 } });
}
