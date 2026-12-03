import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { DevConsoleOtpSender, OtpSender } from './otp.sender';
import { Msg91OtpSender, otpSenderFactory } from './msg91-otp.sender';
import { APP_ENV, type ApiEnv } from '../../env/env.module';
import { ACCESS_TOKEN_TTL_SECONDS, JwtStrategy } from './jwt.strategy';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PermissionsGuard } from './permissions.guard';
import { TokenService } from './token.service';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

/**
 * IdentityModule — in-house auth (ADR-0004) + RBAC enforcement (@ursainyk/rbac).
 * PermissionsGuard is global: any route annotated @Require(...) is checked;
 * routes without the annotation pass through (auth itself, health).
 */
@Module({
  imports: [
    PassportModule,
    // Async: the secret comes from validated config at start-up, not from a
    // read of process.env when this file is imported (ADR-0017).
    JwtModule.registerAsync({
      inject: [APP_ENV],
      useFactory: (env: ApiEnv) => ({
        secret: env.jwtAccessSecret,
        signOptions: { expiresIn: ACCESS_TOKEN_TTL_SECONDS },
      }),
    }),
  ],
  controllers: [AuthController, UsersController],
  providers: [
    AuthService,
    TokenService,
    UsersService,
    JwtStrategy,
    DevConsoleOtpSender,
    Msg91OtpSender,
    {
      provide: OtpSender,
      useFactory: otpSenderFactory, // MSG91 when configured; dev console in development only
      inject: [APP_ENV, DevConsoleOtpSender, Msg91OtpSender],
    },
    // Order matters: authenticate first, then authorize.
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
  ],
  exports: [AuthService],
})
export class IdentityModule {}
