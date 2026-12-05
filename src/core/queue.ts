import os from 'node:os';
import { Job } from './models.js';
import { logger } from './logger.js';

export type JobType =
  | 'cv.summarize'
  | 'feedback.generate'
  | 'interview.reconcile'
  | 'recording.cleanup'
  | 'user.delete';

export async function enqueue(
  type: JobType,
  payload: Record<string, unknown>,
  opts: { runAt?: Date; dedupeKey?: string; maxAttempts?: number } = {},
) {
  try {
    return await Job.create({ type, payload, runAt: opts.runAt, dedupeKey: opts.dedupeKey, maxAttempts: opts.maxAttempts ?? 3 });
  } catch (err: any) {
    if (err?.code === 11000) return null; // same dedupeKey already queued
    throw err;
  }
}

const BACKOFF_MS = [30_000, 120_000, 600_000];
const LOCK_MS = 5 * 60_000;

export type Handler = (payload: any) => Promise<void>;

/** Polls the jobs collection and runs handlers with retries and backoff. */
export function startWorker(handlers: Partial<Record<JobType, Handler>>, concurrency = 4) {
  const workerId = `${os.hostname()}:${process.pid}`;
  let running = 0;
  let stopped = false;

  async function claim() {
    const now = new Date();
    return Job.findOneAndUpdate(
      {
        type: { $in: Object.keys(handlers) },
        $or: [
          { status: 'queued', runAt: { $lte: now } },
          { status: 'running', lockedUntil: { $lt: now } }, // crashed worker
        ],
      },
      { $set: { status: 'running', lockedBy: workerId, lockedUntil: new Date(Date.now() + LOCK_MS) }, $inc: { attempts: 1 } },
      { sort: { runAt: 1 }, new: true },
    );
  }

  async function runOne() {
    const job = await claim();
    if (!job) return false;
    running++;
    const handler = handlers[job.type as JobType]!;
    const log = logger.child({ jobId: String(job._id), type: job.type, attempt: job.attempts });
    try {
      await handler(job.payload);
      await Job.updateOne({ _id: job._id }, { $set: { status: 'done', lockedUntil: null } });
      log.info('job done');
    } catch (err: any) {
      const finalFail = job.attempts >= job.maxAttempts;
      const delay = BACKOFF_MS[Math.min(job.attempts - 1, BACKOFF_MS.length - 1)];
      await Job.updateOne(
        { _id: job._id },
        {
          $set: {
            status: finalFail ? 'failed' : 'queued',
            runAt: new Date(Date.now() + delay),
            lastError: String(err?.stack ?? err).slice(0, 2000),
            lockedUntil: null,
          },
        },
      );
      log.error({ err }, finalFail ? 'job failed permanently' : 'job failed, will retry');
      if (finalFail) await onFinalFailure(job.type as JobType, job.payload);
    } finally {
      running--;
    }
    return true;
  }

  async function loop() {
    while (!stopped) {
      if (running >= concurrency) { await sleep(200); continue; }
      const got = await runOne().catch((err) => { logger.error({ err }, 'queue loop error'); return false; });
      if (!got) await sleep(1000);
    }
  }

  for (let i = 0; i < concurrency; i++) void loop();
  return () => { stopped = true; };
}

let finalFailureHook: (type: JobType, payload: any) => Promise<void> = async () => {};
export function onJobFinalFailure(fn: typeof finalFailureHook) { finalFailureHook = fn; }
async function onFinalFailure(type: JobType, payload: any) {
  try { await finalFailureHook(type, payload); } catch (err) { logger.error({ err }, 'final failure hook error'); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
