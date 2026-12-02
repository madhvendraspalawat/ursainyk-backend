import { Module } from '@nestjs/common';
import { CorrectionsController } from './corrections.controller';
import { CorrectionsService } from './corrections.service';
import { VerificationController } from './verification.controller';
import { VerificationService } from './verification.service';

/**
 * VerificationModule — immutable monthly facts that drive all money
 * (ADR-0005), and their correction by superseding facts (ADR-0015).
 */
@Module({
  controllers: [VerificationController, CorrectionsController],
  providers: [VerificationService, CorrectionsService],
  exports: [VerificationService],
})
export class VerificationModule {}
