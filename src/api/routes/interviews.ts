import { Router } from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { env } from '../../core/config.js';
import { activePrompt, Feedback, Interview, Question, User } from '../../core/models.js';
import { enqueue } from '../../core/queue.js';
import { transition } from '../../core/state.js';
import { createInterviewRoom, dispatchInterviewer, roomNameFor, startRecording, studentToken } from '../../core/livekit.js';
import { signedRecordingUrl } from '../../core/storage.js';
import { logger } from '../../core/logger.js';
import { ah, ApiError } from '../middleware/errors.js';

export const interviewsRouter = Router();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
const joinLimiter = rateLimit({ windowMs: 60_000, limit: 10, keyGenerator: (req) => req.user!.id, standardHeaders: true, legacyHeaders: false });

async function ownInterview(id: string, userId: string) {
  const iv = await Interview.findOne({ _id: id, userId });
  if (!iv) throw new ApiError(404, 'NOT_FOUND');
  return iv;
}

/** Reserve one interview from the monthly quota (resets lazily). Limit 0 = unlimited. */
async function takeQuota(userId: string) {
  if (env.DEFAULT_MONTHLY_QUOTA === 0) {
    await User.updateOne({ _id: userId }, { $inc: { 'interviewQuota.used': 1 } });
    return;
  }
  const now = new Date();
  const user = await User.findById(userId);
  if (!user) throw new ApiError(401, 'UNAUTHENTICATED');
  if (!user.interviewQuota?.resetsAt || user.interviewQuota.resetsAt <= now) {
    const next = new Date(now); next.setMonth(next.getMonth() + 1, 1); next.setHours(0, 0, 0, 0);
    await User.updateOne({ _id: userId }, { $set: { 'interviewQuota.used': 0, 'interviewQuota.resetsAt': next } });
  }
  const ok = await User.findOneAndUpdate(
    { _id: userId, $expr: { $lt: ['$interviewQuota.used', '$interviewQuota.limit'] } },
    { $inc: { 'interviewQuota.used': 1 } },
  );
  if (!ok) throw new ApiError(402, 'QUOTA_EXCEEDED', 'No interviews left this month');
}

// POST /api/interviews
interviewsRouter.post('/', ah(async (req, res) => {
  const body = z.object({
    role: z.string().min(2).max(80),
    level: z.enum(['intern', 'fresher', 'junior', 'mid', 'senior']),
    language: z.enum(['English', 'Hinglish', 'Hindi']).default('English'),
  }).parse(req.body);
  await takeQuota(req.user!.id);
  const iv = await Interview.create({ ...body, userId: req.user!.id, status: 'draft' });
  res.status(201).json({ interviewId: String(iv._id) });
}));

// POST /api/interviews/:id/cv  (async: summary arrives via GET)
interviewsRouter.post('/:id/cv', upload.single('file'), ah(async (req, res) => {
  const iv = await ownInterview(req.params.id, req.user!.id);
  if (!['draft', 'ready'].includes(iv.status)) throw new ApiError(409, 'TOO_LATE');
  const file = req.file;
  if (!file) throw new ApiError(400, 'FILE_REQUIRED');
  if (file.mimetype !== 'application/pdf' || file.buffer.subarray(0, 5).toString() !== '%PDF-') throw new ApiError(400, 'PDF_ONLY');
  // Parse in memory now (fast), summarise in the worker (slow). The PDF itself is never stored.
  const { default: pdfParse } = await import('pdf-parse');
  const text = (await pdfParse(file.buffer)).text.replace(/\s+/g, ' ').trim().slice(0, 20_000);
  if (text.length < 100) throw new ApiError(400, 'CV_UNREADABLE', 'Could not read text from this PDF');
  iv.cvStatus = 'summarizing';
  await iv.save();
  await enqueue('cv.summarize', { interviewId: String(iv._id), text });
  res.status(202).json({ status: 'summarizing' });
}));

// POST /api/interviews/:id/consent
interviewsRouter.post('/:id/consent', ah(async (req, res) => {
  const body = z.object({ accepted: z.literal(true), noticeVersion: z.string().max(20) }).parse(req.body);
  const iv = await ownInterview(req.params.id, req.user!.id);
  if (iv.status === 'draft') {
    await transition(String(iv._id), 'draft', 'ready', { consentAt: new Date(), noticeVersion: body.noticeVersion });
  } else if (iv.status !== 'ready') {
    throw new ApiError(409, 'BAD_STATE');
  }
  res.sendStatus(204);
}));

async function buildQuestionPlan(role: string, level: string, language: string) {
  const qs = await Question.aggregate([
    { $match: { active: true, level, role: { $regex: `^${role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } } },
    { $sample: { size: 6 } },
  ]);
  if (qs.length >= 3) return qs.map((q) => q.text as string);
  // Fallback: let the LLM pick questions for unknown roles.
  return [] as string[];
}

/**
 * POST /api/interviews/:id/join
 * Idempotent: a second tap or a reconnect gets a fresh token for the same room
 * and never dispatches a second interviewer.
 */
interviewsRouter.post('/:id/join', joinLimiter, ah(async (req, res) => {
  const iv = await ownInterview(req.params.id, req.user!.id);
  const id = String(iv._id);
  const roomName = roomNameFor(id);
  const reply = async () => res.json({
    serverUrl: env.LIVEKIT_URL,
    token: await studentToken(req.user!.id, roomName),
    roomName,
    maxDurationSec: env.INTERVIEW_MAX_SECONDS,
  });

  if (iv.status === 'starting' || iv.status === 'live') return reply();
  if (iv.status === 'draft') throw new ApiError(400, 'CONSENT_REQUIRED');
  if (iv.status !== 'ready') throw new ApiError(409, 'BAD_STATE', `Interview is ${iv.status}`);

  // Optional concurrency gate. 0 = no limit in our code; the Anam plan's own
  // concurrent-session limit still applies, so set this to match the plan.
  const active = env.MAX_CONCURRENT_INTERVIEWS > 0
    ? await Interview.countDocuments({ status: { $in: ['starting', 'live'] } })
    : 0;
  if (env.MAX_CONCURRENT_INTERVIEWS > 0 && active >= env.MAX_CONCURRENT_INTERVIEWS) {
    throw new ApiError(409, 'SLOTS_FULL', 'All interviewers are busy. Try again in a minute.', { retryAfterSec: 60 });
  }

  const [questionPlan, prompt] = await Promise.all([buildQuestionPlan(iv.role, iv.level, iv.language), activePrompt('interviewer')]);
  const won = await transition(id, 'ready', 'starting', { roomName, questionPlan, promptVersion: prompt?.version ?? 0, startedAt: new Date() });
  if (!won) return reply(); // a parallel request already started it

  try {
    await createInterviewRoom(roomName);
    // Dispatch first (it's on the critical path for the avatar greeting), record in parallel.
    const [, egress] = await Promise.all([
      dispatchInterviewer(roomName, {
        interviewId: id,
        role: iv.role,
        level: iv.level,
        language: iv.language,
        cvSummary: iv.cvSummary ?? null,
        questionPlan,
        promptText: prompt?.text ?? null,
        maxSeconds: env.INTERVIEW_MAX_SECONDS,
      }),
      startRecording(roomName, id).catch((err) => { logger.error({ err, id }, 'recording failed to start'); return null; }),
    ]);
    if (egress?.egressId) await Interview.updateOne({ _id: id }, { $set: { egressId: egress.egressId } });
  } catch (err) {
    logger.error({ err, id }, 'join failed');
    await transition(id, 'starting', 'failed', { failureReason: 'join_failed' });
    throw new ApiError(502, 'START_FAILED', 'Could not start the interview. Your credit was returned.');
  }
  return reply();
}));

// POST /api/interviews/:id/cancel
interviewsRouter.post('/:id/cancel', ah(async (req, res) => {
  const iv = await ownInterview(req.params.id, req.user!.id);
  const done = await transition(String(iv._id), ['draft', 'ready'], 'cancelled');
  if (!done) throw new ApiError(409, 'BAD_STATE');
  res.sendStatus(204);
}));

// GET /api/interviews?cursor=
interviewsRouter.get('/', ah(async (req, res) => {
  const { cursor, limit } = z.object({ cursor: z.string().optional(), limit: z.coerce.number().min(1).max(50).default(20) }).parse(req.query);
  const filter: Record<string, unknown> = { userId: req.user!.id, status: { $ne: 'cancelled' } };
  if (cursor) filter._id = { $lt: cursor };
  const items = await Interview.find(filter).sort({ _id: -1 }).limit(limit + 1)
    .select('role level language status feedbackReady createdAt durationSec').lean();
  const ids = items.slice(0, limit).map((i) => i._id);
  const scores = await Feedback.find({ interviewId: { $in: ids } }).select('interviewId overallScore').lean();
  const byId = new Map(scores.map((s) => [String(s.interviewId), s.overallScore]));
  res.json({
    items: items.slice(0, limit).map((i) => ({ ...i, id: String(i._id), overallScore: byId.get(String(i._id)) ?? null })),
    nextCursor: items.length > limit ? String(items[limit - 1]._id) : null,
  });
}));

// GET /api/interviews/:id
interviewsRouter.get('/:id', ah(async (req, res) => {
  const iv = await Interview.findOne({ _id: req.params.id, userId: req.user!.id })
    .select('-questionPlan -egressId -quotaRefunded').lean();
  if (!iv) throw new ApiError(404, 'NOT_FOUND');
  const report = iv.feedbackReady ? await Feedback.findOne({ interviewId: iv._id }).select('-_id -__v').lean() : null;
  res.json({ ...iv, id: String(iv._id), report, label: 'Practice guidance, not an official assessment' });
}));

// GET /api/interviews/:id/recording-url
interviewsRouter.get('/:id/recording-url', ah(async (req, res) => {
  const iv = await ownInterview(req.params.id, req.user!.id);
  if (iv.recordingExpiresAt && iv.recordingExpiresAt < new Date()) throw new ApiError(410, 'EXPIRED', 'Replay has expired');
  if (!iv.recordingKey || iv.recordingStatus !== 'EGRESS_COMPLETE') throw new ApiError(404, 'NOT_READY');
  res.json({ url: await signedRecordingUrl(iv.recordingKey, 3600), expiresInSeconds: 3600 });
}));
