import { Global, Injectable, Module } from '@nestjs/common';

/**
 * The API's source of "now" wherever the current time decides money or
 * eligibility: which month is in progress, when someone joined. Injected so
 * tests can pin month boundaries. Tokens, OTP expiry and database timestamps
 * deliberately stay on the real clock.
 */
@Injectable()
export class Clock {
  now(): Date {
    return new Date();
  }
}

@Global()
@Module({ providers: [Clock], exports: [Clock] })
export class ClockModule {}
