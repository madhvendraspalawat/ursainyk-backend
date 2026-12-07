import { Module } from '@nestjs/common';
import { PlacementsModule } from '../placements/placements.module';
import { MatchingController } from './matching.controller';
import { MatchingService } from './matching.service';
import { MatchMetricsService } from './metrics.service';
import {
  MatchMetricsController,
  MatchPolicyController,
  MatchPromotionsController,
} from './policy.controller';
import { MatchPromotionsService } from './promotions.service';
import { MatchPolicyService } from './policy.service';

/** MatchingModule — Phase-1 manual-assisted matching with MATCHING training capture. */
@Module({
  imports: [PlacementsModule],
  // The policy controller first: its routes are more specific.
  controllers: [
    MatchPolicyController,
    MatchMetricsController,
    MatchPromotionsController,
    MatchingController,
  ],
  providers: [
    MatchingService,
    MatchPolicyService,
    MatchMetricsService,
    MatchPromotionsService,
  ],
})
export class MatchingModule {}
