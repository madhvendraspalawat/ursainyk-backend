import { Module } from '@nestjs/common';
import { PlacementsModule } from '../placements/placements.module';
import { MatchingController } from './matching.controller';
import { MatchingService } from './matching.service';
import { MatchPolicyController } from './policy.controller';
import { MatchPolicyService } from './policy.service';

/** MatchingModule — Phase-1 manual-assisted matching with MATCHING training capture. */
@Module({
  imports: [PlacementsModule],
  // The policy controller first: its routes are more specific.
  controllers: [MatchPolicyController, MatchingController],
  providers: [MatchingService, MatchPolicyService],
})
export class MatchingModule {}
