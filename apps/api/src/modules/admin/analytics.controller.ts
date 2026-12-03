import { Controller, Get, Query } from '@nestjs/common';
import { PeriodSchema } from '@ursainyk/contracts';
import { currentPeriod } from '@ursainyk/engine-billing';
import { z } from 'zod';
import { Clock } from '../../common/clock';
import { Require } from '../identity/require.decorator';
import { AnalyticsService } from './analytics.service';

const QuerySchema = z.object({ period: PeriodSchema.optional() });

/** Basic R1 dashboards for the admin console. */
@Controller('analytics')
export class AnalyticsController {
  constructor(
    private readonly analytics: AnalyticsService,
    private readonly clock: Clock,
  ) {}

  @Get('overview')
  @Require('analytics:read')
  overview(@Query() query: unknown) {
    const { period } = QuerySchema.parse(query);
    return this.analytics.overview(period ?? currentPeriod(this.clock.now()));
  }
}
