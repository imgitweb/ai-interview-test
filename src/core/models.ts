import mongoose, { Schema, type InferSchemaType, type Types } from 'mongoose';

// ---------- users ----------
const userSchema = new Schema(
  {
    name: { type: String, default: 'Guest' },
    // Testing mode: one user per phone, created on first request.
    deviceId: { type: String, unique: true, sparse: true },
    email: { type: String, unique: true, sparse: true, lowercase: true, trim: true },
    passwordHash: String,
    role: { type: String, enum: ['student', 'admin'], default: 'student' },
    plan: { type: String, default: 'free' },
    interviewQuota: {
      used: { type: Number, default: 0 },
      limit: { type: Number, default: 5 },
      resetsAt: { type: Date, required: true },
    },
    pushTokens: [{ token: String, platform: String }],
    refreshTokens: [{ hash: String, expiresAt: Date }],
    deletedAt: Date,
  },
  { timestamps: true },
);
export type UserDoc = InferSchemaType<typeof userSchema> & { _id: Types.ObjectId };
export const User = mongoose.model('User', userSchema);

// ---------- interviews ----------
export const INTERVIEW_STATUSES = [
  'draft', 'ready', 'starting', 'live', 'processing', 'completed', 'failed', 'cancelled',
] as const;
export type InterviewStatus = (typeof INTERVIEW_STATUSES)[number];

const interviewSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    role: { type: String, required: true },
    level: { type: String, required: true },
    language: { type: String, default: 'English' },
    cvStatus: { type: String, enum: ['none', 'summarizing', 'ready', 'failed'], default: 'none' },
    cvSummary: String,
    cvSkills: [String],
    questionPlan: [String],
    promptVersion: Number,
    status: { type: String, enum: INTERVIEW_STATUSES, default: 'draft' },
    consentAt: Date,
    noticeVersion: String,
    roomName: { type: String, unique: true, sparse: true },
    egressId: String,
    agentJoinedAt: Date,
    lastHeartbeatAt: Date,
    startedAt: Date,
    endedAt: Date,
    durationSec: Number,
    recordingKey: String,
    recordingStatus: String,
    recordingExpiresAt: Date,
    feedbackReady: { type: Boolean, default: false },
    failureReason: String,
    quotaRefunded: { type: Boolean, default: false },
  },
  { timestamps: true },
);
interviewSchema.index({ userId: 1, createdAt: -1 });
interviewSchema.index({ status: 1, lastHeartbeatAt: 1 });
export type InterviewDoc = InferSchemaType<typeof interviewSchema> & { _id: Types.ObjectId };
export const Interview = mongoose.model('Interview', interviewSchema);

// ---------- turns ----------
const turnSchema = new Schema({
  interviewId: { type: Schema.Types.ObjectId, required: true },
  seq: { type: Number, required: true },
  speaker: { type: String, enum: ['user', 'assistant'], required: true },
  text: { type: String, required: true },
  startedAt: Date,
  endedAt: Date,
});
turnSchema.index({ interviewId: 1, seq: 1 }, { unique: true });
export const Turn = mongoose.model('Turn', turnSchema);

// ---------- feedbacks ----------
const feedbackSchema = new Schema(
  {
    interviewId: { type: Schema.Types.ObjectId, required: true, unique: true },
    tooShort: { type: Boolean, default: false },
    overallScore: Number,
    scores: { communication: Number, technicalDepth: Number, confidence: Number, structure: Number },
    strengths: [String],
    gaps: [String],
    modelAnswers: [{ question: String, betterAnswer: String, _id: false }],
    model: String,
    promptVersion: Number,
    rubricVersion: Number,
  },
  { timestamps: true },
);
export const Feedback = mongoose.model('Feedback', feedbackSchema);

// ---------- usage ----------
const usageSchema = new Schema({
  interviewId: { type: Schema.Types.ObjectId, required: true, unique: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  day: { type: String, required: true, index: true }, // YYYY-MM-DD (IST)
  roomMinutes: Number,
  avatarMinutes: Number,
  estimatedCostUsd: Number,
});
export const Usage = mongoose.model('Usage', usageSchema);

// ---------- jobs (Mongo-backed queue) ----------
const jobSchema = new Schema(
  {
    type: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ['queued', 'running', 'done', 'failed'], default: 'queued' },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 3 },
    runAt: { type: Date, default: () => new Date() },
    lockedBy: String,
    lockedUntil: Date,
    lastError: String,
    dedupeKey: { type: String, unique: true, sparse: true },
  },
  { timestamps: true },
);
jobSchema.index({ status: 1, runAt: 1 });
export const Job = mongoose.model('Job', jobSchema);

// ---------- webhook de-duplication ----------
const webhookEventSchema = new Schema({
  eventId: { type: String, required: true, unique: true },
  type: String,
  roomName: String,
  receivedAt: { type: Date, default: () => new Date(), expires: 60 * 60 * 24 * 7 },
});
export const WebhookEvent = mongoose.model('WebhookEvent', webhookEventSchema);

// ---------- question bank ----------
const questionSchema = new Schema({
  role: { type: String, required: true },
  level: { type: String, required: true },
  language: { type: String, default: 'English' },
  text: { type: String, required: true },
  followUpHints: [String],
  tags: [String],
  active: { type: Boolean, default: true },
});
questionSchema.index({ role: 1, level: 1, active: 1 });
export const Question = mongoose.model('Question', questionSchema);

// ---------- prompts (versioned) ----------
const promptSchema = new Schema(
  {
    kind: { type: String, enum: ['interviewer', 'report', 'cv'], required: true },
    version: { type: Number, required: true },
    text: { type: String, required: true },
    active: { type: Boolean, default: false },
  },
  { timestamps: true },
);
promptSchema.index({ kind: 1, version: 1 }, { unique: true });
export const Prompt = mongoose.model('Prompt', promptSchema);

export async function activePrompt(kind: 'interviewer' | 'report' | 'cv') {
  return Prompt.findOne({ kind, active: true }).sort({ version: -1 }).lean();
}
