import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { env } from './config.js';

let client: GoogleGenAI | null = null;
function ai() {
  if (!env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not set');
  client ??= new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
  return client;
}

/** Calls Gemini with a JSON schema and validates the answer with zod. */
export async function generateJson<T>(opts: {
  model: string;
  prompt: string;
  jsonSchema: Record<string, unknown>;
  validator: z.ZodType<T>;
  temperature?: number;
}): Promise<T> {
  const res = await ai().models.generateContent({
    model: opts.model,
    contents: opts.prompt,
    config: {
      responseMimeType: 'application/json',
      responseJsonSchema: opts.jsonSchema,
      temperature: opts.temperature ?? 0.2,
    },
  });
  const text = res.text;
  if (!text) throw new Error('empty Gemini response');
  return opts.validator.parse(JSON.parse(text));
}

// ---------- feedback report ----------
export const reportJsonSchema = {
  type: 'object',
  properties: {
    overallScore: { type: 'integer', minimum: 0, maximum: 100 },
    scores: {
      type: 'object',
      properties: {
        communication: { type: 'integer', minimum: 0, maximum: 100 },
        technicalDepth: { type: 'integer', minimum: 0, maximum: 100 },
        confidence: { type: 'integer', minimum: 0, maximum: 100 },
        structure: { type: 'integer', minimum: 0, maximum: 100 },
      },
      required: ['communication', 'technicalDepth', 'confidence', 'structure'],
    },
    strengths: { type: 'array', items: { type: 'string' } },
    gaps: { type: 'array', items: { type: 'string' } },
    modelAnswers: {
      type: 'array',
      items: {
        type: 'object',
        properties: { question: { type: 'string' }, betterAnswer: { type: 'string' } },
        required: ['question', 'betterAnswer'],
      },
    },
  },
  required: ['overallScore', 'scores', 'strengths', 'gaps', 'modelAnswers'],
};

const score = z.number().int().min(0).max(100);
export const reportValidator = z.object({
  overallScore: score,
  scores: z.object({ communication: score, technicalDepth: score, confidence: score, structure: score }),
  strengths: z.array(z.string()).max(10),
  gaps: z.array(z.string()).max(10),
  modelAnswers: z.array(z.object({ question: z.string(), betterAnswer: z.string() })).max(10),
});
export type Report = z.infer<typeof reportValidator>;

// ---------- CV summary ----------
export const cvJsonSchema = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    skills: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'skills'],
};
export const cvValidator = z.object({ summary: z.string().max(2000), skills: z.array(z.string()).max(30) });
