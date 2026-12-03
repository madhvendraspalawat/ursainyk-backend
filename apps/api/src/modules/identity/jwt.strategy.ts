import { Inject, Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { APP_ENV, type ApiEnv } from '../../env/env.module';
import type { AuthUser, JwtPayload } from './auth-user';

export const ACCESS_TOKEN_TTL_SECONDS = 900;

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(@Inject(APP_ENV) env: ApiEnv) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: env.jwtAccessSecret,
    });
  }

  /** Return value becomes request.user. */
  validate(payload: JwtPayload): AuthUser {
    return {
      userId: payload.sub,
      kind: payload.kind,
      roles: payload.roles,
      territoryIds: payload.tid ?? [],
      orgIds: payload.oid ?? [],
    };
  }
}
