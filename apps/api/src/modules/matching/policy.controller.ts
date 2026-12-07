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
  MatchMetricsQuerySchema,
  MatchPolicyKillSchema,
  MatchPolicyPatchSchema,
} from '@ursainyk/contracts';
import { z } from 'zod';
import { CurrentUser, type AuthUser } from '../identity/auth-user';
import { Require } from '../identity/require.decorator';
import { MatchMetricsService } from './metrics.service';
import { MatchPolicyService } from './policy.service';

const IdSchema = z.string().uuid();

/**
 * The matcher's switches (ADR-0021). The powers are split: the Super Admin
 * switches a territory on and tunes it (configure); Ops and the Super Admin
 * can stop it at once (update); the ESM Manager can look.
 */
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
