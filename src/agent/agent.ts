/**
 * AI interviewer agent (LiveKit Agents for Node.js).
 *
 * Latency choices (target: ~1 s from the student stopping to the avatar speaking):
 * - VAD prewarmed once per worker process, not per interview.
 * - Semantic turn detector + short endpointing delay: replies start as soon as the
 *   student has finished a thought, without cutting them off mid-sentence.
 * - Preemptive generation: the LLM (and optionally TTS) starts on the partial
 *   transcript while the turn is still being confirmed.
 * - Adaptive interruptions: "hmm/okay" backchannels don't stop the avatar, real
 *   interruptions do, instantly.
 * - Tiny replies (1-2 sentences) so TTS + lip sync finish fast.
 * - Recording is started by the API, so nothing slow sits before the greeting.
 * - Turn saving is batched and fire-and-forget; it never blocks the voice loop.
 */
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  const psDir = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
  const currentPath = process.env.PATH || process.env.Path || '';
  if (!currentPath.toLowerCase().includes(psDir.toLowerCase())) {
    process.env.PATH = `${currentPath}${path.delimiter}${psDir}`;
  }
}
import { type JobContext, type JobProcess, ServerOptions, cli, defineAgent, inference, log, metrics, voice } from '@livekit/agents';
import * as silero from '@livekit/agents-plugin-silero';
import * as anam from '@livekit/agents-plugin-anam';
import { RoomEvent, TrackKind, type RemoteParticipant } from '@livekit/rtc-node';
import { greetingText, interviewerInstructions, type InterviewMeta } from './prompts.js';

const API_URL = process.env.API_URL ?? 'http://127.0.0.1:3000';
const INTERNAL_KEY = process.env.INTERNAL_KEY ?? '';
const num = (v: string | undefined, d: number) => (v ? Number(v) : d);

/** Anam's lip-sync engine expects 24 kHz PCM (same value the official Python plugin uses). */
const AVATAR_SAMPLE_RATE = 24_000;

/** Speed multiplier for Cartesia sonic-3: 0.6 (slowest) .. 1.5 (fastest), 1.0 = normal. */
function clampSpeed(v: string | undefined): number | undefined {
  if (!v?.trim()) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(1.5, Math.max(0.6, n));
}

/** Each provider names its speed knob differently; Deepgram Aura has none. */
function ttsSpeedOptions(model: string, speed: number | undefined) {
  if (speed === undefined || speed === 1) return {};
  if (model.startsWith('cartesia/') || model.startsWith('xai/') || model.startsWith('fishaudio')) return { modelOptions: { speed } };
  if (model.startsWith('inworld/')) return { modelOptions: { speaking_rate: speed } };
  if (model.startsWith('rime/')) return { modelOptions: { speed_alpha: 1 / speed } }; // rime: >1 = slower
  return {};
}

/** Hindi text needs the Hindi voice model; Hinglish (Latin script) defaults to English, override via env. */
function ttsLanguageFor(language: string | undefined): string {
  if (language === 'Hindi') return process.env.LIVE_TTS_LANGUAGE_HINDI ?? 'hi';
  if (language === 'Hinglish') return process.env.LIVE_TTS_LANGUAGE_HINGLISH ?? 'en';
  return 'en';
}

class Interviewer extends voice.Agent {
  constructor(m: InterviewMeta) {
    super({ instructions: interviewerInstructions(m) });
  }
}

/** Non-blocking, batched, retried turn reporter. */
class TurnReporter {
  private seq = 0;
  private buffer: Record<string, unknown>[] = [];
  private timer: NodeJS.Timeout | null = null;
  constructor(private interviewId: string) {}

  add(speaker: 'user' | 'assistant', text: string) {
    if (!text?.trim()) return;
    const now = new Date().toISOString();
    this.buffer.push({ interviewId: this.interviewId, seq: this.seq++, speaker, text: text.trim(), startedAt: now, endedAt: now });
    this.timer ??= setTimeout(() => void this.flush(), 1500);
  }

  async flush(retries = 3): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.buffer.length) return;
    const batch = this.buffer.splice(0, this.buffer.length);
    for (let i = 0; i <= retries; i++) {
      try {
        const r = await fetch(`${API_URL}/internal/turns`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-internal-key': INTERNAL_KEY },
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(5000),
        });
        if (r.ok) return;
      } catch { /* retry */ }
      await new Promise((res) => setTimeout(res, 500 * 2 ** i));
    }
    console.error('turns lost after retries', batch.length);
  }
}

function waitForStudent(room: JobContext['room'], avatarIdentity?: string, timeoutMs = 15_000): Promise<boolean> {
  const isCandidate = (p: RemoteParticipant) =>
    p.identity.startsWith('student_') ||
    (!p.identity.startsWith('EG_') && (!avatarIdentity || p.identity !== avatarIdentity));
  for (const p of room.remoteParticipants.values()) {
    if (isCandidate(p)) return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const cleanup = () => {
      clearTimeout(timer);
      room.off(RoomEvent.ParticipantConnected, onConnected);
      room.off(RoomEvent.Disconnected, onDisconnected);
    };
    const onConnected = (p: RemoteParticipant) => {
      if (!isCandidate(p)) return;
      cleanup();
      resolve(true);
    };
    const onDisconnected = () => {
      cleanup();
      resolve(false);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, timeoutMs);
    room.on(RoomEvent.ParticipantConnected, onConnected);
    room.on(RoomEvent.Disconnected, onDisconnected);
  });
}

function heartbeat(interviewId: string, state: 'joined' | 'alive' | 'ending') {
  return fetch(`${API_URL}/internal/sessions/${interviewId}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-key': INTERNAL_KEY },
    body: JSON.stringify({ state }),
    signal: AbortSignal.timeout(5000),
  }).catch((err) => console.error('heartbeat failed', err));
}

export default defineAgent({
  // Runs once per worker process: loading VAD here keeps it off the call's critical path.
  prewarm: async (proc: JobProcess) => {
    proc.userData.vad = await silero.VAD.load();
  },

  entry: async (ctx: JobContext) => {
    const m = JSON.parse(ctx.job.metadata || '{}') as InterviewMeta;
    const maxSeconds = m.maxSeconds ?? num(process.env.INTERVIEW_MAX_SECONDS, 540);
    await ctx.connect();

    const turns = new TurnReporter(m.interviewId);
    void heartbeat(m.interviewId, 'joined');
    const hb = setInterval(() => void heartbeat(m.interviewId, 'alive'), 30_000);

    // ---- Voice (TTS) -------------------------------------------------------
    // Anam lip-syncs the raw PCM we stream to it and expects 24 kHz audio (the official
    // Python plugin pins 24 kHz). LiveKit Inference TTS defaults to 16 kHz, and the JS Anam
    // plugin does not resample, so the avatar played 16 kHz audio as 24 kHz: 1.5x too fast.
    // We synthesize at 24 kHz and also pin the avatar audio output to 24 kHz below.
    const ttsModel = process.env.LIVE_TTS_MODEL ?? 'cartesia/sonic-3';
    const ttsVoice = process.env.LIVE_TTS_VOICE?.trim() || undefined;
    const ttsSpeed = clampSpeed(process.env.LIVE_TTS_SPEED);
    const ttsLanguage = ttsLanguageFor(m.language);
    const ttsFallback = [
      ...(ttsVoice ? [{ model: ttsModel, voice: '' }] : []),
      ...(ttsLanguage === 'en' && ttsModel !== 'deepgram/aura-2' ? [{ model: 'deepgram/aura-2', voice: 'thalia' }] : []),
    ];
    const session = new voice.AgentSession({
      vad: ctx.proc.userData.vad as silero.VAD,
      stt: new inference.STT({
        model: process.env.LIVE_STT_MODEL ?? 'deepgram/nova-3',
        language: m.language === 'English' ? 'en' : 'multi', // 'multi' handles Hindi-English code-switching
      }),
      llm: new inference.LLM({ model: process.env.LIVE_LLM_MODEL ?? 'google/gemini-3.1-flash-lite' }),
      tts: new inference.TTS({
        model: ttsModel,
        sampleRate: AVATAR_SAMPLE_RATE,
        language: ttsLanguage,
        ...(ttsVoice ? { voice: ttsVoice } : {}),
        ...(ttsSpeedOptions(ttsModel, ttsSpeed) as any),
        ...(ttsFallback.length ? { fallback: ttsFallback } : {}),
      }),
      turnHandling: {
        turnDetection: new inference.TurnDetector(),
        endpointing: {
          minDelay: num(process.env.ENDPOINTING_MIN_DELAY_MS, 450),
          maxDelay: num(process.env.ENDPOINTING_MAX_DELAY_MS, 2500),
        },
        interruption: {
          mode: 'adaptive', // ignores "hmm", "okay"; stops instantly on real interruptions
          minDuration: 400,
        },
        preemptiveGeneration: {
          enabled: true,
          preemptiveTts: true, // more latency saved, small extra cost on cancelled guesses
          maxSpeechDuration: 10_000,
        },
      },
    });

    // Save finished turns (non-blocking).
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev: any) => {
      const role = ev.item?.role;
      if (role === 'user' || role === 'assistant') turns.add(role, ev.item.textContent ?? '');
    });

    // Latency metrics: watch eou delay, LLM TTFT and TTS TTFB in the logs / LiveKit dashboard.
    const logger = log();
    session.on(voice.AgentSessionEventTypes.MetricsCollected, (ev: any) => metrics.logMetrics(ev.metrics));
    session.on(voice.AgentSessionEventTypes.Error, (ev: any) => logger.error({ err: ev }, 'agent session error'));
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev: any) => logger.info({ oldState: ev.oldState, newState: ev.newState }, 'agent state'));
    session.on(voice.AgentSessionEventTypes.SpeechCreated, (ev: any) => logger.info({ source: ev.source }, 'speech created'));

    // Face: Anam joins as a second participant and lip-syncs the TTS audio when configured.
    // Otherwise, LiveKit RoomIO publishes the TTS voice directly into the room.
    const personaId = process.env.ANAM_PERSONA_ID?.trim();
    const avatarId = process.env.ANAM_AVATAR_ID?.trim();
    const anamConfigured = process.env.ANAM_ENABLED !== 'false' && Boolean(process.env.ANAM_API_KEY?.trim()) && Boolean(personaId || avatarId);
    const waitPlaybackStart = process.env.ANAM_WAIT_PLAYBACK_START === 'true';
    let avatarIdentity: string | undefined;
    let avatarSession: anam.AvatarSession | undefined;
    let avatarActive = false;

    if (anamConfigured) {
      try {
        const avatar = new anam.AvatarSession({
          personaConfig: personaId
            ? { personaId }
            : {
                name: 'Interviewer',
                avatarId: avatarId!,
                avatarModel: process.env.ANAM_AVATAR_MODEL ?? 'cara-4.1-express',
              },
        });
        await avatar.start(session, ctx.room);
        avatarSession = avatar;
        avatarIdentity = avatar.avatarIdentity;
        avatarActive = true;
        // Pin Anam audio output to 24 kHz; only replace the plugin's DataStreamAudioOutput
        // when waitPlaybackStart is explicitly enabled, avoiding duplicate RPC/stream tasks.
        if (waitPlaybackStart) {
          session.output.audio = new voice.DataStreamAudioOutput({
            room: ctx.room,
            destinationIdentity: avatar.avatarIdentity,
            sampleRate: AVATAR_SAMPLE_RATE,
            waitRemoteTrack: TrackKind.KIND_VIDEO,
            waitPlaybackStart: true,
          });
        } else if (session.output.audio) {
          session.output.audio.sampleRate = AVATAR_SAMPLE_RATE;
        }
      } catch (err) {
        logger.warn({ err, avatarId, personaId }, 'Anam avatar unavailable, falling back to LiveKit voice');
      }
    }
    logger.info({ ttsModel, ttsVoice: ttsVoice ?? '(gateway default)', ttsSpeed, ttsLanguage, sampleRate: AVATAR_SAMPLE_RATE, avatarActive, waitPlaybackStart }, 'voice config');

    await session.start({
      agent: new Interviewer(m),
      room: ctx.room,
      // Live captions: text streams on "lk.transcription", synced word-by-word to the voice output.
      outputOptions: avatarActive
        ? { transcriptionEnabled: true, syncTranscription: true }
        : { audioEnabled: true, transcriptionEnabled: true, syncTranscription: true },
    });

    let ending = false;
    const end = async (reason: string) => {
      if (ending) return;
      ending = true;
      console.log('ending interview', m.interviewId, reason);
      clearInterval(hb);
      void heartbeat(m.interviewId, 'ending');
      await turns.flush();
      ctx.shutdown(reason);
    };

    // Hard stop before Anam's 10-minute cap: polite close, then shut down.
    const closeTimer = setTimeout(async () => {
      const handle = session.generateReply({ instructions: 'Thank the candidate warmly in one or two sentences and close the interview.' });
      await Promise.race([handle.waitForPlayout?.(), new Promise((r) => setTimeout(r, 15_000))]).catch(() => {});
      await end('time_limit');
    }, maxSeconds * 1000);

    // If the student leaves, end quickly so room_finished (and the report) arrive fast.
    let leaveTimer: NodeJS.Timeout | null = null;
    ctx.room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
      if (!p.identity.startsWith('student_')) return;
      leaveTimer = setTimeout(() => void end('student_left'), 20_000); // grace period for a 4G reconnect
    });
    ctx.room.on(RoomEvent.ParticipantConnected, (p: RemoteParticipant) => {
      if (p.identity.startsWith('student_') && leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; }
    });

    ctx.addShutdownCallback(async () => {
      clearTimeout(closeTimer);
      clearInterval(hb);
      await turns.flush();
    });

    // Wait for both the student and avatar video (if enabled) before speaking the greeting,
    // then hand the turn to the user to confirm they are ready.
    const [studentJoined] = await Promise.all([
      waitForStudent(ctx.room, avatarIdentity),
      avatarSession?.waitForJoin({ timeout: 20_000 }).catch((err) => logger.warn({ err }, 'avatar waitForJoin failed')),
    ]);
    logger.info({ studentJoined, avatarActive, participants: [...ctx.room.remoteParticipants.values()].map((p) => p.identity) }, 'readyForGreeting');
    if (!ending) {
      try {
        const greetingHandle = session.say(greetingText(m), { allowInterruptions: false, addToChatCtx: true });
        await Promise.race([greetingHandle.waitForPlayout?.(), new Promise((r) => setTimeout(r, 15_000))]);
      } catch (err) {
        logger.error({ err }, 'greeting playback failed');
      }
    }
  },
});

cli.runApp(
  new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: process.env.LIVEKIT_AGENT_NAME ?? 'interviewer',
    // Keep one warm idle process ready so a new interview never waits for a cold start.
    numIdleProcesses: 1,
    // Windows + tsx + Silero VAD prewarm can exceed the default 10 s runner init timeout.
    initializeProcessTimeout: 60_000,
  }),
);
