import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { createPrismaClient, type Db } from '@ursainyk/db';
import { APP_ENV, type ApiEnv } from '../env/env.module';

@Injectable()
export class PrismaService implements OnModuleDestroy {
  readonly db: Db;

  constructor(@Inject(APP_ENV) env: ApiEnv) {
    // Validated at boot (ADR-0017): required in production, the
    // docker-compose database in development.
    this.db = createPrismaClient(env.databaseUrl);
  }

  async onModuleDestroy() {
    await this.db.$disconnect();
  }
}
