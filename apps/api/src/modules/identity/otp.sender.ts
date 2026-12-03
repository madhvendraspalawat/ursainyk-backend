import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_ENV, type ApiEnv } from '../../env/env.module';

/** Provider interface for delivering a sign-in code. */
export abstract class OtpSender {
  abstract send(phone: string, code: string): Promise<void>;
}

/**
 * Development only: writes the code to the log so a developer can sign in
 * without an SMS provider. A sign-in code in a log is a credential leak, so
 * this refuses to run in strict (production) mode. It cannot be selected
 * there anyway: startup fails without an SMS provider (ADR-0017). The check
 * here is a second guard, in case that wiring ever changes.
 */
@Injectable()
export class DevConsoleOtpSender extends OtpSender {
  private readonly logger = new Logger('DevConsoleOtpSender');

  constructor(@Inject(APP_ENV) private readonly env: ApiEnv) {
    super();
  }

  send(phone: string, code: string): Promise<void> {
    if (this.env.strict)
      return Promise.reject(
        new Error('DevConsoleOtpSender must not run outside development'),
      );
    this.logger.log(`OTP for ${phone}: ${code}`);
    return Promise.resolve();
  }
}
