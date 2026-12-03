import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import {
  createPrismaClient,
  createReadinessProbe,
  type Db,
  type ReadinessProbe,
} from '@ursainyk/db';
import { APP_ENV, type ApiEnv } from '../env/env.module';

@Injectable()
export class PrismaService implements OnApplicationShutdown {
  readonly db: Db;
  private readonly probe: ReadinessProbe;

  constructor(@Inject(APP_ENV) env: ApiEnv) {
    // Validated at boot (ADR-0017): required in production, the
    // docker-compose database in development.
    this.db = createPrismaClient(env.databaseUrl);
    this.probe = createReadinessProbe(env.databaseUrl);
  }

  /** Does the database answer? Bounded and isolated from the main pool. */
  ready(): Promise<boolean> {
    return this.probe.check();
  }

  /**
   * Shutdown, not module-destroy: Nest runs destroy hooks BEFORE it closes
   * the HTTP server and shutdown hooks after. Disconnecting in a destroy
   * hook would take the database away from requests still in flight.
   */
  async onApplicationShutdown() {
    await this.probe.close();
    await this.db.$disconnect();
  }
}
