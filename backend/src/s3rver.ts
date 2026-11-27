import path from 'path';
import fs from 'fs';
// @ts-ignore
import S3rver from 's3rver';

const storageDir = process.env.STORAGE_DIR
  ? path.resolve(process.env.STORAGE_DIR)
  : path.resolve(process.cwd(), '../storage');

if (!fs.existsSync(storageDir)) {
  fs.mkdirSync(storageDir, { recursive: true });
}

const s3rver = new S3rver({
  port: 4569,
  address: '127.0.0.1',
  directory: storageDir,
  configureBuckets: [
    {
      name: 'music-bucket',
    },
  ],
  silent: true,
});

export async function startS3rver() {
  try {
    const { address, port } = await s3rver.run();
    console.log(`[S3rver] S3-compatible storage emulator running at http://${address}:${port}`);
    console.log(`[S3rver] Bucket 'music-bucket' ready. Directory: ${storageDir}`);
  } catch (err) {
    console.error('[S3rver] Failed to start S3 emulator:', err);
  }
}
