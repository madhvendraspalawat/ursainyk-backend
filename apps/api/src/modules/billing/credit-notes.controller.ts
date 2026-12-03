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
  CorrectionRejectSchema,
  CreditNoteCreateSchema,
  CreditNoteListQuerySchema,
} from '@ursainyk/contracts';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentUser, type AuthUser } from '../identity/auth-user';
import { Require } from '../identity/require.decorator';
import { CreditNotesService } from './credit-notes.service';

const IdSchema = z.string().uuid();

/** Credit notes (ADR-0016): Finance issues, a second person approves. */
@Controller('credit-notes')
export class CreditNotesController {
  constructor(private readonly creditNotes: CreditNotesService) {}

  /** 201: issued and waiting for approval. 200: replay of the same idempotencyKey. */
  @Post()
  @Require('credit_note:create')
  async issue(
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { status, note } = await this.creditNotes.issue(
      actor,
      CreditNoteCreateSchema.parse(body),
    );
    res.status(status);
    return note;
  }

  @Get()
  @Require('credit_note:read')
  list(@Query() query: unknown) {
    return this.creditNotes.list(CreditNoteListQuerySchema.parse(query));
  }

  @Post(':id/approve')
  @HttpCode(200)
  @Require('credit_note:approve')
  approve(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
  ) {
    const { note } = CorrectionApproveSchema.parse(body ?? {});
    return this.creditNotes.approve(actor, IdSchema.parse(id), note);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @Require('credit_note:approve')
  reject(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
  ) {
    const { note } = CorrectionRejectSchema.parse(body);
    return this.creditNotes.reject(actor, IdSchema.parse(id), note);
  }
}
