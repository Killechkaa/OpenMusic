import { S3Client, HeadBucketCommand } from '@aws-sdk/client-s3';

export interface S3TestResult {
  ok: boolean;
  message: string;
  elapsedMs: number;
}

export interface S3Credentials {
  endpoint?: string;
  bucket?: string;
  region?: string;
  accessKey?: string;
  secretKey?: string;
}

/**
 * Fast, isolated S3 connectivity check. Uses a temporary client and never
 * mutates the running application's S3 client or environment.
 */
export async function testS3Connection(options: S3Credentials): Promise<S3TestResult> {
  const started = Date.now();
  const endpoint = options.endpoint || process.env.S3_ENDPOINT;
  const bucket = options.bucket || process.env.S3_BUCKET;

  if (!endpoint || !bucket) {
    return { ok: false, message: 'Укажите Endpoint и Bucket', elapsedMs: 0 };
  }

  const client = new S3Client({
    region: options.region || process.env.S3_REGION || 'auto',
    endpoint,
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: {
      accessKeyId: options.accessKey ?? process.env.S3_ACCESS_KEY ?? '',
      secretAccessKey: options.secretKey ?? process.env.S3_SECRET_KEY ?? '',
    },
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);

  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }), {
      abortSignal: controller.signal,
      requestTimeout: 4000,
    } as any);
    return {
      ok: true,
      message: 'Соединение установлено',
      elapsedMs: Date.now() - started,
    };
  } catch (err: any) {
    const name = err?.name || 'Error';
    const message = name === 'AbortError' || name === 'TimeoutError'
      ? 'Таймаут подключения (4 с)'
      : `Ошибка подключения: ${name}`;
    return { ok: false, message, elapsedMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
    client.destroy();
  }
}
