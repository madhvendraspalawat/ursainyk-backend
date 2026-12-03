import { ZodError } from 'zod';

export interface ErrorBody {
  statusCode: number;
  error: string;
  message: string;
  issues?: { path: string; code: string; message: string }[];
  requestId?: string;
}

/**
 * The response for a thrown value that is not already an HTTP error.
 *
 *  validation   400 with the issues. They describe the schema, never the
 *               payload values, so they are safe to echo.
 *  duplicate    409, without naming the column: which field collided can
 *               tell a caller that someone else's email or phone exists.
 *  missing row  404.
 *  anything else  500 with a fixed message and the request id, so support
 *               can find the log line. Nothing about the cause leaves the
 *               process.
 */
export function errorBody(exception: unknown, requestId?: string): ErrorBody {
  if (isZodError(exception))
    return {
      statusCode: 400,
      error: 'Bad Request',
      message: 'validation failed',
      issues: exception.issues.map((i) => ({
        path: i.path.join('.'),
        code: i.code,
        message: i.message,
      })),
    };
  const code = prismaCode(exception);
  if (code === 'P2002')
    return { statusCode: 409, error: 'Conflict', message: 'already exists' };
  if (code === 'P2025')
    return { statusCode: 404, error: 'Not Found', message: 'not found' };
  return {
    statusCode: 500,
    error: 'Internal Server Error',
    message: 'internal error',
    ...(requestId && { requestId }),
  };
}

function isZodError(e: unknown): e is ZodError {
  return (
    e instanceof ZodError ||
    // A second copy of zod in the tree would fail instanceof.
    (e instanceof Error &&
      e.name === 'ZodError' &&
      Array.isArray((e as { issues?: unknown }).issues))
  );
}

/** The error code of a Prisma "known request" error, else undefined. */
export function prismaCode(e: unknown): string | undefined {
  if (!(e instanceof Error) || e.name !== 'PrismaClientKnownRequestError')
    return undefined;
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/** Errors raised by Express middleware (body too large, bad encoding): they carry their own 4xx status. */
export function isClientHttpError(e: unknown): boolean {
  if (e === null || typeof e !== 'object') return false;
  const status =
    (e as { statusCode?: unknown }).statusCode ??
    (e as { status?: unknown }).status;
  return typeof status === 'number' && status >= 400 && status < 500;
}
