import { S3Client, CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
import dotenv from 'dotenv';

dotenv.config();

const s3Endpoint = process.env.S3_ENDPOINT || 'http://127.0.0.1:4569';
const s3Region = process.env.S3_REGION || 'us-east-1';
const s3AccessKey = process.env.S3_ACCESS_KEY || 'S3RVER';
const s3SecretKey = process.env.S3_SECRET_KEY || 'S3RVER';
export const BUCKET_NAME = process.env.S3_BUCKET || 'music-bucket';

export const s3Client = new S3Client({
  region: s3Region,
  endpoint: s3Endpoint,
  forcePathStyle: true,
  credentials: {
    accessKeyId: s3AccessKey,
    secretAccessKey: s3SecretKey,
  },
});

export async function ensureBucketExists() {
  try {
    await s3Client.send(new HeadBucketCommand({ Bucket: BUCKET_NAME }));
  } catch {
    try {
      await s3Client.send(new CreateBucketCommand({ Bucket: BUCKET_NAME }));
      console.log(`[S3] Created bucket: ${BUCKET_NAME}`);
    } catch (err) {
      console.error(`[S3] Error ensuring bucket ${BUCKET_NAME}:`, err);
    }
  }
}
