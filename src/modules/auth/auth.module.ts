import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { Env } from '../../config/env';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { EmailCodeService } from './email-codes';
import { GoogleIdentityService } from './google-identity';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PasswordPolicyService } from './password-policy';
import { SessionService } from './session.service';

@Global()
@Module({
  imports: [
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        secret: config.get('JWT_ACCESS_SECRET', { infer: true }),
        signOptions: { algorithm: 'HS256' },
        verifyOptions: { algorithms: ['HS256'] },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    SessionService,
    PasswordPolicyService,
    GoogleIdentityService,
    EmailCodeService,
    { provide: APP_GUARD, useClass: JwtAuthGuard },
  ],
  // SettingsModule uses SessionService for the Devices endpoints; AccountModule uses PasswordPolicyService,
  // and GoogleIdentityService to confirm sensitive changes on accounts made with Google.
  // OrgModule uses EmailCodeService for organisation sign-up.
  exports: [SessionService, PasswordPolicyService, GoogleIdentityService, EmailCodeService, JwtModule],
})
export class AuthModule {}
