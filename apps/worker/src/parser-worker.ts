import { normaliseLanguages } from '@ursainyk/contracts';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Worker, type Job } from 'bullmq';
import type IORedis from 'ioredis';
import type { Db } from '@ursainyk/db';
import { s3ClientOptions, type WorkerEnv } from '@ursainyk/env';
import {
  createResumeParser,
  validateResumeFile,
  type ParsedProfile,
} from '@ursainyk/parser';
import { clamavConfigured, scanBytes } from './clamav';
import type { OutboxJob } from './notifications-worker';

export const PARSER_QUEUE = 'parser';

/**
 * Async résumé parsing (ADR-0008): download from S3, run the parser behind
 * the interface (Claude vision when ANTHROPIC_API_KEY is set, deterministic
 * stub otherwise), and PROPOSE fields onto the candidate — only where the
 * human hasn't already written something. Parser output is never
 * authoritative; the Reviewer gate decides. At-least-once safe: reprocessing
 * a PARSED document is a no-op.
 */
export function startParserWorker(
  connection: IORedis,
  db: Db,
  env: WorkerEnv,
): Worker<OutboxJob> {
  // Production: region only, credentials from the task role (ADR-0017).
  const s3 = new S3Client(s3ClientOptions(env.s3));
  const bucket = env.s3.bucket;
  // Production requires the parser key, so the stub never runs there.
  const parser = createResumeParser();

  return new Worker<OutboxJob>(
    PARSER_QUEUE,
    async (job: Job<OutboxJob>) => {
      const { documentId } = job.data.payload as { documentId: string };
      const doc = await db.document.findUnique({ where: { id: documentId } });
      if (!doc || doc.status === 'PARSED') return; // idempotent replay

      try {
        const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: doc.s3Key }));
        const bytes = Buffer.from(await object.Body!.transformToByteArray());

        // ── Ingestion pipeline: nothing about uploaded bytes is trusted. ──
        // 1. Structural validation: size, magic bytes vs declared mime,
        //    PDF threat heuristics, image-bomb guard (pure, pinned tests).
        const verdict = validateResumeFile({ kind: doc.kind, mime: doc.mime, bytes });
        if (!verdict.ok) {
          await reject(db, doc.id, `validation: ${verdict.reason}`);
          return; // rejected, not retried
        }
        // 2. Antivirus (when clamd is configured). Unreachable daemon throws
        //    → retry; a configured scanner is never silently skipped.
        if (clamavConfigured()) {
          const scan = await scanBytes(bytes);
          if (!scan.clean) {
            await reject(db, doc.id, `malware: ${scan.signature ?? 'unknown signature'}`);
            return;
          }
        }
        // 3. Parse. The content stays untrusted — the extraction prompt treats
        //    it as data, and zod bounds the output shape.
        const parsed = await parser.parse({ kind: doc.kind, mime: doc.mime, bytes });
        await applyProposal(db, doc.candidateId, doc.id, parsed, parser.name);
      } catch (e) {
        await db.document.update({
          where: { id: doc.id },
          data: { status: 'FAILED', error: String(e).slice(0, 500) },
        });
        throw e; // BullMQ retries; rate limits degrade to slow, never dropped
      }
    },
    {
      connection,
      concurrency: 2, // vision-LLM rate limits: low parallelism, queue absorbs bursts
      // Retry with backoff comes from the queue's defaultJobOptions set by the relay.
    },
  );
}

/** Quarantine: keep the object for forensics, block it from the pipeline. */
async function reject(db: Db, documentId: string, reason: string): Promise<void> {
  await db.document.update({
    where: { id: documentId },
    data: { status: 'REJECTED', error: reason.slice(0, 500) },
  });
  await db.auditLog.create({
    data: {
      actorType: 'service',
      actorId: 'worker:ingestion',
      action: 'document.rejected',
      entity: 'Document',
      entityId: documentId,
      data: { reason: reason.slice(0, 200) },
      visibility: 'SUPER', // rejected uploads are a security signal
    },
  });
}

/** Fill only empty fields — never overwrite what a human already entered. */
async function applyProposal(
  db: Db,
  candidateId: string,
  documentId: string,
  parsed: ParsedProfile,
  parserName: string,
): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL app.territory_ids = '*'`);
    const candidate = await tx.candidate.findUniqueOrThrow({ where: { id: candidateId } });
    const { confidence, ...fields } = parsed;
    const proposal = Object.fromEntries(
      Object.entries(fields).filter(([key, value]) => {
        if (value === undefined) return false;
        const current = candidate[key as keyof typeof candidate];
        return current === null || current === '' || (Array.isArray(current) && current.length === 0);
      }),
    );
    await tx.candidate.update({
      where: { id: candidateId },
      data: {
        ...proposal,
        // Stored as codes, like every other way languages are written:
        // matching compares them with a requirement's codes.
        ...(Array.isArray(proposal.languages) && {
          languages: normaliseLanguages(proposal.languages as string[]),
        }),
        // Raw parser output kept verbatim for the Reviewer diff + training set (ADR-0012).
        profile: { parser: parserName, confidence, parsed: fields },
      },
    });
    await tx.document.update({ where: { id: documentId }, data: { status: 'PARSED' } });
    await tx.auditLog.create({
      data: {
        actorType: 'service',
        actorId: `worker:${parserName}`,
        action: 'parser.parsed',
        entity: 'Document',
        entityId: documentId,
        data: { confidence, fieldsProposed: Object.keys(proposal) },
        visibility: 'SUPER',
      },
    });
  });
}
