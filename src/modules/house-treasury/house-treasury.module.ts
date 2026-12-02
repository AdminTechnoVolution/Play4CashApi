import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { User, UserSchema } from '../user/schemas/user.schema';
import { PaymentsModule } from '../payments/payments.module';
import { HouseTreasuryController } from './house-treasury.controller';
import { HouseTreasuryService } from './house-treasury.service';
import { HouseLedger, HouseLedgerSchema } from './schemas/house-ledger.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: HouseLedger.name, schema: HouseLedgerSchema },
      // The pre-V2 ledger populates administrator_id from users.
      { name: User.name, schema: UserSchema },
    ]),
    PaymentsModule,
  ],
  controllers: [HouseTreasuryController],
  providers: [HouseTreasuryService],
})
export class HouseTreasuryModule {}
