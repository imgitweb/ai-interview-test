import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(3000),
  API_URL: z.string().url().default('http://127.0.0.1:3000'),
  PUBLIC_API_URL: z.string().url().optional(),
  LOG_LEVEL: z.string().default('info'),

  MONGODB_URI: z.string().min(1),

  // 'none' = testing mode: no login, each phone is identified by an x-device-id header.
  // 'jwt'  = email + password login (for later).
  AUTH_MODE: z.enum(['none', 'jwt']).default('none'),
  ADMIN_KEY: z.string().min(16),
  JWT_ACCESS_SECRET: z.string().default(''),
  JWT_REFRESH_SECRET: z.string().default(''),
  ACCESS_TOKEN_TTL: z.string().default('15m'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(30),
  DEFAULT_MONTHLY_QUOTA: z.coerce.number().default(0), // 0 = unlimited
  ADMIN_EMAILS: z.string().default(''),

  INTERNAL_KEY: z.string().min(16),

  LIVEKIT_URL: z.string().min(1),
  LIVEKIT_API_KEY: z.string().min(1),
  LIVEKIT_API_SECRET: z.string().min(1),
  LIVEKIT_AGENT_NAME: z.string().default('interviewer'),

  LIVE_LLM_MODEL: z.string().default('google/gemini-3.1-flash-lite'),
  LIVE_STT_MODEL: z.string().default('deepgram/nova-3'),
  LIVE_TTS_MODEL: z.string().default('deepgram/aura-2'),
  LIVE_TTS_VOICE: z.string().default('thalia'),

  MAX_CONCURRENT_INTERVIEWS: z.coerce.number().default(0), // 0 = no limit in our code
  INTERVIEW_MAX_SECONDS: z.coerce.number().default(540),
  ENDPOINTING_MIN_DELAY_MS: z.coerce.number().default(450),
  ENDPOINTING_MAX_DELAY_MS: z.coerce.number().default(2500),

  ANAM_API_KEY: z.string().optional(),
  ANAM_AVATAR_ID: z.string().optional(),
  ANAM_AVATAR_MODEL: z.string().default('cara-4.1-express'),

  GEMINI_API_KEY: z.string().optional(),
  REPORT_MODEL: z.string().default('gemini-3.1-flash-lite'),
  CV_MODEL: z.string().default('gemini-3.1-flash-lite'),

  SPACES_KEY: z.string().min(1),
  SPACES_SECRET: z.string().min(1),
  SPACES_BUCKET: z.string().min(1),
  SPACES_REGION: z.string().default('blr1'),
  SPACES_ENDPOINT: z.string().url().default('https://blr1.digitaloceanspaces.com'),
  RECORDING_RETENTION_DAYS: z.coerce.number().default(90),

  SENTRY_DSN: z.string().optional(),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
if (env.AUTH_MODE === 'jwt' && (env.JWT_ACCESS_SECRET.length < 16 || env.JWT_REFRESH_SECRET.length < 16)) {
  console.error('AUTH_MODE=jwt needs JWT_ACCESS_SECRET and JWT_REFRESH_SECRET (16+ chars)');
  process.exit(1);
}
export const adminEmails = new Set(
  env.ADMIN_EMAILS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
);
