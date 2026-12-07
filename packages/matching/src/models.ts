import { createHash } from 'node:crypto';
import type { Prisma } from '@ursainyk/db';
import {
  canonicalJson,
  validateArtefact,
  type LinearArtefact,
} from '@ursainyk/engine-learning';

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** The checksum stored with a model and checked every time it is loaded. */
export const artefactHash = (artefact: unknown) => sha256(canonicalJson(artefact));

export class ModelUnusableError extends Error {}

/**
 * A model that is fit to rank: it exists, is not marked corrupt, its
 * artefact matches its checksum, and it was fitted on the features and
 * rules this code computes.
 * @throws ModelUnusableError
 */
export async function loadServingModel(
  tx: Prisma.TransactionClient,
  modelId: string,
): Promise<LinearArtefact> {
  const model = await tx.matchModel.findUnique({ where: { id: modelId } });
  if (!model) throw new ModelUnusableError('model not found');
  if (model.status === 'CORRUPT') throw new ModelUnusableError('model is marked corrupt');
  if (artefactHash(model.artefact) !== model.artefactSha256)
    throw new ModelUnusableError('artefact does not match its checksum');
  try {
    return validateArtefact(model.artefact);
  } catch (e) {
    throw new ModelUnusableError(e instanceof Error ? e.message : 'artefact rejected');
  }
}
