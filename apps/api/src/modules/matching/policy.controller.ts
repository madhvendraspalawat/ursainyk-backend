import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  MatchEvaluationListQuerySchema,
  MatchMetricsQuerySchema,
  MatchPolicyKillSchema,
  MatchPolicyPatchSchema,
  MatchPromotionApproveSchema,
  MatchPromotionListQuerySchema,
  MatchPromotionRejectSchema,
} from '@ursainyk/contracts';
import { z } from 'zod';
import { CurrentUser, type AuthUser } from '../identity/auth-user';
import { Require } from '../identity/require.decorator';
import { MatchMetricsService } from './metrics.service';
import { MatchPolicyService } from './policy.service';
import { MatchPromotionsService } from './promotions.service';

const IdSchema = z.string().uuid();

/**
 * The matcher's switches (ADR-0021). The powers are split: the Super Admin
 * switches a territory on and tunes it (configure); Ops and the Super Admin
 * can stop it at once (update); the ESM Manager can look.
 */
/**
 * Promotion requests (ADR-0021): the matcher asks, with its evidence, to
 * move a territory from rules to a learned ranker; Ops decides. The Super
 * Admin switches matching on and so does not also approve its promotion.
 */
@Controller('matching')
export class MatchPromotionsController {
  constructor(private readonly promotions: MatchPromotionsService) {}

  @Get('promotions')
  @Require('matching_policy:read')
  list(@Query() query: unknown, @CurrentUser() actor: AuthUser) {
    return this.promotions.list(
      actor,
      MatchPromotionListQuerySchema.parse(query),
    );
  }

  @Get('evaluations')
  @Require('matching_policy:read')
  evaluations(@Query() query: unknown, @CurrentUser() actor: AuthUser) {
    return this.promotions.evaluations(
      actor,
      MatchEvaluationListQuerySchema.parse(query),
    );
  }

  @Post('promotions/:id/approve')
  @HttpCode(200)
  @Require('matching_policy:approve')
  approve(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
  ) {
    const { note } = MatchPromotionApproveSchema.parse(body ?? {});
    return this.promotions.approve(actor, IdSchema.parse(id), note);
  }

  @Post('promotions/:id/reject')
  @HttpCode(200)
  @Require('matching_policy:approve')
  reject(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
  ) {
    const { note } = MatchPromotionRejectSchema.parse(body);
    return this.promotions.reject(actor, IdSchema.parse(id), note);
  }
}

@Controller('matching/metrics')
export class MatchMetricsController {
  constructor(private readonly metrics: MatchMetricsService) {}

  @Get()
  @Require('matching_policy:read')
  get(@Query() query: unknown, @CurrentUser() actor: AuthUser) {
    return this.metrics.metrics(actor, MatchMetricsQuerySchema.parse(query));
  }
}

@Controller('matching/policy')
export class MatchPolicyController {
  constructor(private readonly policy: MatchPolicyService) {}

  @Get()
  @Require('matching_policy:read')
  list() {
    return this.policy.list();
  }

  @Get(':territoryId')
  @Require('matching_policy:read')
  get(@Param('territoryId') territoryId: string) {
    return this.policy.get(IdSchema.parse(territoryId));
  }

  @Patch(':territoryId')
  @Require('matching_policy:configure')
  patch(
    @Param('territoryId') territoryId: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
  ) {
    return this.policy.patch(
      actor,
      IdSchema.parse(territoryId),
      MatchPolicyPatchSchema.parse(body),
    );
  }

  @Post(':territoryId/kill')
  @HttpCode(200)
  @Require('matching_policy:update')
  kill(
    @Param('territoryId') territoryId: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
  ) {
    const { note } = MatchPolicyKillSchema.parse(body ?? {});
    return this.policy.setKillSwitch(
      actor,
      IdSchema.parse(territoryId),
      true,
      note,
    );
  }

  @Post(':territoryId/unkill')
  @HttpCode(200)
  @Require('matching_policy:update')
  unkill(
    @Param('territoryId') territoryId: string,
    @Body() body: unknown,
    @CurrentUser() actor: AuthUser,
  ) {
    const { note } = MatchPolicyKillSchema.parse(body ?? {});
    return this.policy.setKillSwitch(
      actor,
      IdSchema.parse(territoryId),
      false,
      note,
    );
  }
}
