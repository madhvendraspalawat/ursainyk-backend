import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { APP_ENV, EnvModule, type ApiEnv } from './env/env.module';
import { PrismaModule } from './prisma/prisma.module';
import { IdentityModule } from './modules/identity/identity.module';
import { CandidatesModule } from './modules/candidates/candidates.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { ParserModule } from './modules/parser/parser.module';
import { ScoringModule } from './modules/scoring/scoring.module';
import { RequirementsModule } from './modules/requirements/requirements.module';
import { MatchingModule } from './modules/matching/matching.module';
import { PlacementsModule } from './modules/placements/placements.module';
import { VerificationModule } from './modules/verification/verification.module';
import { BillingModule } from './modules/billing/billing.module';
import { PayoutsModule } from './modules/payouts/payouts.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { I18nModule } from './modules/i18n/i18n.module';
import { AuditModule } from './modules/audit/audit.module';
import { ConfigModule } from './modules/config/config.module';
import { AdminModule } from './modules/admin/admin.module';
import { ClockModule } from './common/clock';

/**
 * Modular monolith (ADR-0002): one bounded-context module per folder under ./modules.
 * Modules are empty shells until their workstream starts.
 */
@Module({
  imports: [
    // Per-IP rate limiting; tight per-route overrides via @Throttle on auth endpoints.
    ThrottlerModule.forRootAsync({
      inject: [APP_ENV],
      useFactory: (env: ApiEnv) => ({
        throttlers: [{ ttl: 60_000, limit: 20 }],
        // e2e suites hammer auth endpoints by design. A development switch:
        // production refuses to start with it set (ADR-0017).
        skipIf: () => env.throttleDisabled,
      }),
    }),
    EnvModule,
    PrismaModule,
    ClockModule,
    IdentityModule,
    CandidatesModule,
    DocumentsModule,
    ParserModule,
    ScoringModule,
    RequirementsModule,
    MatchingModule,
    PlacementsModule,
    VerificationModule,
    BillingModule,
    PayoutsModule,
    NotificationsModule,
    I18nModule,
    AuditModule,
    ConfigModule,
    AdminModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Global guards run in module-init order (imports first), so the effective
    // chain is authenticate -> authorize -> throttle; throttling covers @Public
    // routes too, which is what the OTP/login limits are for.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
