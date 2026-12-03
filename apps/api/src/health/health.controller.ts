import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../modules/identity/public.decorator';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Liveness and readiness. Public, never rate limited, never detailed: an
 * unauthenticated caller learns "up" or "not ready" and nothing else.
 *
 *  /health  the process is up. No I/O. This is what a load balancer and the
 *           container health check should use: if it depended on the
 *           database, one database blip would get every task replaced.
 *  /ready   the database answers. For deploy smoke tests and monitoring.
 *
 * Neither is part of the OpenAPI contract.
 */
@Public()
@SkipThrottle()
@Controller()
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready() {
    if (!(await this.prisma.ready()))
      throw new ServiceUnavailableException({ status: 'unavailable' });
    return { status: 'ok' };
  }
}
