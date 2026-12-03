import { ArgumentsHost, Catch, HttpException, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Request, Response } from 'express';
import { describeError } from '@ursainyk/log';
import { errorBody, isClientHttpError, prismaCode } from './error-response';
import { routePattern } from './http-logging';
import { currentRequestFields } from './request-context';
import { reportError } from './sentry';

/**
 * The one exception filter (ADR-0019). Registered once, in configureApp.
 *
 * HTTP errors pass through to Nest untouched, so a 429 keeps its headers
 * and a 401 its body. Everything else is mapped by `errorBody`; a 500 is
 * logged with the request id, through the redacting logger, and answered
 * with a body that says nothing about the cause.
 */
@Catch()
export class AllExceptionsFilter extends BaseExceptionFilter {
  private readonly logger = new Logger('errors');

  catch(exception: unknown, host: ArgumentsHost): void {
    if (
      host.getType() !== 'http' ||
      exception instanceof HttpException ||
      (isClientHttpError(exception) && prismaCode(exception) === undefined)
    )
      return super.catch(exception, host);

    const { requestId, userId } = currentRequestFields();
    const body = errorBody(exception, requestId);
    if (body.statusCode >= 500) {
      this.logger.error({
        message: 'unhandled error',
        ...describeError(exception),
      });
      // Only these are reported: a 4xx is the caller's mistake, not ours.
      const req = host.switchToHttp().getRequest<Request>();
      reportError(exception, {
        requestId,
        userId,
        method: req.method,
        route: routePattern(req),
      });
    }
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(body.statusCode)
      .json(body);
  }
}
