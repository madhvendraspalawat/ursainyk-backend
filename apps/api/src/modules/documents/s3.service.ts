import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { s3ClientOptions } from '@ursainyk/env';
import { APP_ENV, type ApiEnv } from '../../env/env.module';

const PRESIGN_TTL_SECONDS = 600;

/**
 * Document storage: AWS S3 in production, MinIO locally. Signed URLs only.
 * In production the client is given a region and nothing else, so the AWS
 * SDK takes its credentials from the task role (ADR-0017).
 */
@Injectable()
export class S3Service implements OnModuleInit {
  private readonly logger = new Logger('S3Service');
  readonly bucket: string;
  private readonly client: S3Client;
  private readonly strict: boolean;

  constructor(@Inject(APP_ENV) env: ApiEnv) {
    this.bucket = env.s3.bucket;
    this.client = new S3Client(s3ClientOptions(env.s3));
    this.strict = env.strict;
  }

  /**
   * Development convenience: MinIO starts empty, so create the bucket.
   * Production buckets are provisioned by infrastructure, never from here.
   */
  async onModuleInit() {
    if (this.strict) return;
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      try {
        await this.client.send(
          new CreateBucketCommand({ Bucket: this.bucket }),
        );
        this.logger.log(`created bucket ${this.bucket}`);
      } catch (e) {
        this.logger.warn(`bucket check failed: ${String(e).slice(0, 120)}`);
      }
    }
  }

  presignUpload(key: string, mime: string): Promise<string> {
    return getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: mime,
      }),
      { expiresIn: PRESIGN_TTL_SECONDS },
    );
  }

  presignDownload(key: string): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        // Serving hardening: force download + the stored content type, so a
        // crafted file can never render/execute in a portal browser tab.
        ResponseContentDisposition: 'attachment',
      }),
      {
        expiresIn: PRESIGN_TTL_SECONDS,
      },
    );
  }

  async objectSize(key: string): Promise<number | null> {
    try {
      const head = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return head.ContentLength ?? null;
    } catch {
      return null;
    }
  }
}
