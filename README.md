# AI Interview Coach: backend

Node.js 20 + TypeScript. Three processes from one codebase, as in the backend design doc:

| Process | Entry | What it does |
| --- | --- | --- |
| `api` | `src/api/server.ts` | REST API for the app, LiveKit webhooks, `/internal` for the agent |
| `worker` | `src/worker/index.ts` | Mongo-backed job queue: CV summary, feedback report, reaper, cleanup, account deletion |
| `agent` | `src/agent/agent.ts` | LiveKit Agents interviewer: STT, LLM, TTS, Anam avatar |

## Run locally

```bash
cp .env.example .env        # fill in keys
npm install
npm run agent:download-files # VAD / turn-detector model files, once
npm run seed                 # starter question bank + prompt v1
npm run dev:api              # terminal 1
npm run dev:worker           # terminal 2
npm run dev:agent            # terminal 3
```

LiveKit webhooks need a public URL in dev: run `ngrok http 3000` and add
`https://<ngrok>/webhooks/livekit` in LiveKit Cloud, Settings, Webhooks.

## Deploy (DigitalOcean Droplet, BLR1)

```bash
cd /srv/backend && npm ci && npm run build && npm run agent:download-files
pm2 start deploy/ecosystem.config.cjs && pm2 save && pm2 startup
# Nginx: copy deploy/nginx.conf, then certbot --nginx -d api.example.com
```

Also create a Spaces lifecycle rule that deletes `interviews/` objects after
`RECORDING_RETENTION_DAYS` (the worker's nightly cleanup is a backup).

## Browser test page (`/test`)

Open `http://<api-host>:3000/test` (served when `AUTH_MODE=none` or outside production).
Live captions come from LiveKit text streams on the `lk.transcription` topic (agent captions are synced word by word to the avatar audio; your own speech shows as interim text, then final).
The page also shows Aria's state (listening / thinking / speaking), reply latency, mic level, and the transcript with a copy button. Shortcuts: M mute, C captions, V camera.

## Avatar voice speed

Anam expects 24 kHz audio. LiveKit Inference TTS defaults to 16 kHz and the JS Anam plugin does not resample, which made the avatar talk too fast.
`src/agent/agent.ts` now synthesizes at 24 kHz and pins the avatar audio output to 24 kHz. Tune the pace with `LIVE_TTS_SPEED` (0.6 to 1.5, 1.0 = normal).

## Testing mode (no login)

In the app, once at first launch:

```ts
import * as SecureStore from 'expo-secure-store';
import * as Crypto from 'expo-crypto';
let deviceId = await SecureStore.getItemAsync('deviceId');
if (!deviceId) { deviceId = Crypto.randomUUID(); await SecureStore.setItemAsync('deviceId', deviceId); }
// then on every API call: headers: { 'x-device-id': deviceId }
```

Each phone becomes its own guest user, so testers only see their own interviews.
Anyone who has the API URL can use it, so keep the URL private during testing and turn on `AUTH_MODE=jwt` before a public pilot.

## Running many interviews at once

Our code has no limit when `MAX_CONCURRENT_INTERVIEWS=0`. Three things still cap how many run together:

1. **Anam plan**: live avatar sessions at once (build guide: Explorer 3, Growth 5, more on higher plans). This is the real limit; set `MAX_CONCURRENT_INTERVIEWS` to it.
2. **Agent CPU**: each interview runs in its own agent process. Watch CPU on the Droplet; past ~70% at peak, add a second agent Droplet (same code, same `.env`). LiveKit spreads interviews across them automatically.
3. **LiveKit plan minutes**: participant and recording minutes per month.

## Endpoints

| Method + path | Notes |
| --- | --- |
| (auth) | **Testing mode (`AUTH_MODE=none`, default): no login.** The app makes a random UUID once, stores it, and sends `x-device-id: <uuid>` on every `/api` call. Later, `AUTH_MODE=jwt` turns on POST /api/auth/signup, /login, /refresh, /logout |
| GET /api/me, POST /api/me/push-token, DELETE /api/me | Profile + quota, Expo push token, account deletion |
| POST /api/interviews | `{ role, level, language }`; quota unlimited while `DEFAULT_MONTHLY_QUOTA=0` |
| POST /api/interviews/:id/cv | multipart `file` (PDF, 5 MB). Async; poll `cvStatus` |
| POST /api/interviews/:id/consent | `{ accepted: true, noticeVersion }` |
| POST /api/interviews/:id/join | `{ serverUrl, token, roomName, maxDurationSec }`. Idempotent. Many interviews can run at once; 409 `SLOTS_FULL` only if `MAX_CONCURRENT_INTERVIEWS` is set |
| POST /api/interviews/:id/cancel | before the call only; refunds quota |
| GET /api/interviews, GET /api/interviews/:id | history (cursor) and detail + report |
| GET /api/interviews/:id/recording-url | 1-hour signed link |
| POST /internal/turns, /internal/sessions/:id/heartbeat | agent only (`x-internal-key`) |
| POST /webhooks/livekit | signed by LiveKit, de-duplicated |
| GET /admin/sessions/live, /admin/usage, /admin/jobs/failed, POST /admin/interviews/:id/retry-feedback | `x-admin-key` header |
| GET /healthz | db, queue lag, last agent heartbeat |

## Smooth, low-lag conversation: what is done and what to tune

Target from the build guide: about 1 second from the student stopping to the avatar speaking.

Done in `src/agent/agent.ts`:

1. **Warm processes**: VAD loads in `prewarm`, and `numIdleProcesses: 1` keeps a ready process, so a new interview never waits on a cold start.
2. **Nothing slow before the greeting**: recording starts from the API in parallel with agent dispatch, not inside the agent.
3. **Semantic turn detection + short endpointing** (`ENDPOINTING_MIN_DELAY_MS=450`): replies start when the student has finished a thought. Raise to 600 if students get cut off; lower to 350 for snappier replies.
4. **Preemptive generation with TTS**: the LLM and voice start on the partial transcript while the turn is being confirmed.
5. **Adaptive interruptions**: "hmm", "okay" don't stop the avatar; real interruptions stop it at once.
6. **Short replies**: the prompt caps turns at 1-2 sentences; long replies are the biggest source of perceived lag.
7. **Turn saving never blocks the voice loop**: batched, fire-and-forget, retried.
8. **Metrics logged** (`metrics.logMetrics`): watch end-of-utterance delay, LLM time-to-first-token and TTS time-to-first-byte in the agent logs and LiveKit's dashboard.
9. **4G drop grace**: a student who drops for under 20 s can rejoin the same room (`/join` is idempotent).

Things outside this code that matter just as much:

- **Region**: Droplet in BLR1 and a LiveKit Cloud project close to India. The agent's distance to LiveKit adds to every turn.
- **Agent box size**: keep the agent's CPU under ~70% at peak; move it to its own Droplet as the design says.
- **App side**: call `/join` while the consent screen is open so the token and room are ready; use headphones-friendly echo cancellation (on by default in LiveKit RN); show a "listening / thinking" indicator from the agent's state so short waits feel intentional.
- **Model ids**: confirm `LIVE_LLM_MODEL` against LiveKit Inference's model list; a slower or larger model is the quickest way to add lag.

## Not verified here

The code type-checks against the real SDK versions in `package.json` (`npm run typecheck`).
It has not been run against live LiveKit, Anam, Gemini, Spaces or MongoDB; do the build guide's go-live checklist before the pilot.
