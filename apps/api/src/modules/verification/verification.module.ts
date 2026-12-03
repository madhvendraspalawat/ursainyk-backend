import { Module } from '@nestjs/common';
import { CorrectionsController } from './corrections.controller';
import { CorrectionsService } from './corrections.service';
import { FactWriter } from './fact-writer';
import { VerificationController } from './verification.controller';
import { VerificationService } from './verification.service';

/**
 * VerificationModule — immutable monthly facts that drive all money
 * (ADR-0005), and their correction by superseding facts (ADR-0015).
 * FactWriter is exported for credit notes (ADR-0016), which supersede a
 * fact as part of reversing its ledger lines.
 */
@Module({
  controllers: [VerificationController, CorrectionsController],
  providers: [VerificationService, CorrectionsService, FactWriter],
  exports: [VerificationService, FactWriter],
})
export class VerificationModule {}
