import { Module } from '@nestjs/common';
import { VerificationModule } from '../verification/verification.module';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { CreditNotesController } from './credit-notes.controller';
import { CreditNotesService } from './credit-notes.service';

/**
 * BillingModule — manual-assisted runs over the pure engine; ledger
 * projections (ADR-0005); credit notes that reverse a billed person-month
 * (ADR-0016).
 */
@Module({
  imports: [VerificationModule],
  controllers: [BillingController, CreditNotesController],
  providers: [BillingService, CreditNotesService],
})
export class BillingModule {}
