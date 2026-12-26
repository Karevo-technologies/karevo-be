import { Module } from '@nestjs/common';
import { JobsModule } from '../../jobs/jobs.module';
import { AccountController } from './account.controller';
import { AccountService } from './account.service';

@Module({
  imports: [JobsModule],
  controllers: [AccountController],
  providers: [AccountService],
})
export class AccountModule {}
