import { AccessToken, EncodedFileOutput, LiveKitAPI, S3Upload, WebhookReceiver } from 'livekit-server-sdk';
import { env } from './config.js';

export const lk = new LiveKitAPI({ host: env.LIVEKIT_URL.replace(/^wss:/, 'https:'), apiKey: env.LIVEKIT_API_KEY, secret: env.LIVEKIT_API_SECRET });
export const webhookReceiver = new WebhookReceiver(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);

export const roomNameFor = (interviewId: string) => `int_${interviewId}`;
export const recordingKeyFor = (interviewId: string) => `interviews/${interviewId}.mp4`;

/** Room with hard limits so a stuck call can't run forever or let strangers in. */
export async function createInterviewRoom(roomName: string) {
  return lk.room.createRoom({
    name: roomName,
    maxParticipants: 0, // 0 = unlimited participants
    emptyTimeout: 60, // seconds an empty room lives before closing
    departureTimeout: 20, // seconds after the last participant leaves
  });
}

/**
 * Recording is started by the API (not the agent), so a crashed agent can't
 * leave a call unrecorded. Audio+video of the whole room, speaker layout.
 */
export async function startRecording(roomName: string, interviewId: string) {
  const file = new EncodedFileOutput({
    filepath: recordingKeyFor(interviewId),
    output: {
      case: 's3',
      value: new S3Upload({
        accessKey: env.SPACES_KEY,
        secret: env.SPACES_SECRET,
        bucket: env.SPACES_BUCKET,
        region: env.SPACES_REGION,
        endpoint: env.SPACES_ENDPOINT,
        forcePathStyle: true,
      }),
    },
  });
  return lk.egress.startRoomCompositeEgress(roomName, { file }, { layout: 'speaker' });
}

export async function dispatchInterviewer(roomName: string, metadata: Record<string, unknown>) {
  return lk.agentDispatch.createDispatch(roomName, env.LIVEKIT_AGENT_NAME, { metadata: JSON.stringify(metadata) });
}

export async function studentToken(userId: string, roomName: string) {
  const at = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, { identity: `student_${userId}`, ttl: '15m' });
  at.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true, canPublishData: true });
  return at.toJwt();
}
