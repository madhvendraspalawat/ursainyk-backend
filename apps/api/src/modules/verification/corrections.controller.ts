import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  CorrectionApproveSchema,
  CorrectionListQuerySchema,
  CorrectionRejectSchema,
  VerificationCorrectionCreateSchema,
  VerificationListQuerySchema,
} from '@ursainyk/contracts';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentUser, type AuthUser } from '../identity/auth-user';
import { Require } from '../identity/require.decorator';
import { CorrectionsService } from './corrections.service';

const IdSchema = z.string().uuid();

/** Corrections of verification facts (ADR-0015). */
@Controller()
export class CorrectionsController {
  constructor(private readonly corrections: CorrectionsService) {}

  @Get('verifications')
  @Require('verification:read')
  listFacts(@Query() query: unknown, @CurrentUser() actor: AuthUser) {
    return this.corrections.listFacts(
      actor,
      VerificationListQuerySchema.parse(query),
    );
  }

  /**
   * 201: applied at once (downward or money-neutral).
   * 202: upward, waiting for approval.
   * 200: replay of an earlier request with the same idempotencyKey.
   */
  @Post('verifications/:id/corrections')
  @Require('verification_correction:create')
  async correct(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { status, correction } = await this.corrections.correct(
      actor,
      IdSchema.parse(id),
      VerificationCorrectionCreateSchema.parse(body),
    );
    res.status(status);
    return correction;
  }

  @Get('verification-corrections')
  @Require('verification_correction:read')
  list(@Query() query: unknown, @CurrentUser() actor: AuthUser) {
    return this.corrections.list(actor, CorrectionListQuerySchema.parse(query));
  }

  @Post('verification-corrections/:id/approve')
  @HttpCode(200)
  @Require('verification_correction:approve')
  approve(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
  ) {
    const { note } = CorrectionApproveSchema.parse(body ?? {});
    return this.corrections.approve(actor, IdSchema.parse(id), note);
  }

  @Post('verification-corrections/:id/reject')
  @HttpCode(200)
  @Require('verification_correction:approve')
  reject(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
  ) {
    const { note } = CorrectionRejectSchema.parse(body);
    return this.corrections.reject(actor, IdSchema.parse(id), note);
  }

  /** Close a blocked request without a credit note. Note required. */
  @Post('verification-corrections/:id/dismiss')
  @HttpCode(200)
  @Require('credit_note:approve')
  dismiss(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
  ) {
    const { note } = CorrectionRejectSchema.parse(body);
    return this.corrections.dismiss(actor, IdSchema.parse(id), note);
  }
}
