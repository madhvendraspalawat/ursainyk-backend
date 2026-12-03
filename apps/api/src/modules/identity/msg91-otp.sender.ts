import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { APP_ENV, type ApiEnv } from '../../env/env.module';
import { OtpSender } from './otp.sender';

/**
 * MSG91 Flow API sender (ADR-0004). Sends OUR generated code via an approved
 * DLT template with a `##code##` variable. Selected by the OtpSender factory
 * whenever MSG91 is configured, which production requires (ADR-0017).
 */
@Injectable()
export class Msg91OtpSender extends OtpSender {
  private readonly logger = new Logger('Msg91OtpSender');

  constructor(@Inject(APP_ENV) private readonly env: ApiEnv) {
    super();
  }

  async send(phone: string, code: string): Promise<void> {
    if (!this.env.msg91)
      throw new ServiceUnavailableException('MSG91 not configured');
    const { authKey: authkey, templateId } = this.env.msg91;

    const res = await fetch('https://control.msg91.com/api/v5/flow', {
      method: 'POST',
      headers: { authkey, 'content-type': 'application/json' },
      body: JSON.stringify({
        template_id: templateId,
        recipients: [{ mobiles: phone.replace(/^\+/, ''), code }],
      }),
    });
    if (!res.ok) {
      // Never log the code or the full phone number.
      this.logger.error(
        `MSG91 send failed: ${res.status} for ${phone.slice(0, 6)}…`,
      );
      throw new ServiceUnavailableException('OTP delivery failed');
    }
  }
}

/**
 * MSG91 whenever it is configured. In strict mode it always is: startup
 * fails otherwise, so the console sender is never chosen in production.
 */
export function otpSenderFactory(
  env: ApiEnv,
  dev: OtpSender,
  msg91: Msg91OtpSender,
): OtpSender {
  return env.msg91 ? msg91 : dev;
}
