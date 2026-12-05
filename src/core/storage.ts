import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from './config.js';

export const s3 = new S3Client({
  region: 'us-east-1', // required by the SDK; Spaces ignores it
  endpoint: env.SPACES_ENDPOINT,
  forcePathStyle: false,
  credentials: { accessKeyId: env.SPACES_KEY, secretAccessKey: env.SPACES_SECRET },
});

export async function signedRecordingUrl(key: string, expiresIn = 3600) {
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: env.SPACES_BUCKET, Key: key }), { expiresIn });
}

export async function deleteRecording(key: string) {
  await s3.send(new DeleteObjectCommand({ Bucket: env.SPACES_BUCKET, Key: key }));
}
