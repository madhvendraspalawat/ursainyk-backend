import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  PlacementCreateSchema,
  PlacementListQuerySchema,
  PlacementStageSchema,
} from '@ursainyk/contracts';
import { z } from 'zod';
import { CurrentUser, type AuthUser } from '../identity/auth-user';
import { Require } from '../identity/require.decorator';
import { PlacementsService } from './placements.service';

const IdSchema = z.string().uuid();

@Controller('placements')
export class PlacementsController {
  constructor(private readonly placements: PlacementsService) {}

  @Post()
  @Require('placement:create')
  async create(
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { candidateId, requirementId } = PlacementCreateSchema.parse(body);
    const { placement, created } = await this.placements.create(
      actor,
      candidateId,
      requirementId,
    );
    // 201 for a new placement, 200 when the pair already had one (ADR-0014).
    res.status(created ? HttpStatus.CREATED : HttpStatus.OK);
    return placement;
  }

  @Patch(':id/stage')
  @Require('placement:update')
  setStage(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
  ) {
    const { stage, joinedOn } = PlacementStageSchema.parse(body);
    return this.placements.setStage(actor, IdSchema.parse(id), stage, joinedOn);
  }

  @Get()
  @Require('placement:read')
  list(@Query() query: unknown, @CurrentUser() actor: AuthUser) {
    return this.placements.list(actor, PlacementListQuerySchema.parse(query));
  }
}
