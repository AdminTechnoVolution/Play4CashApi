import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { AdminRoute } from '../../common/decorators/admin-route.decorator';
import { AdminAuthGuard } from '../admin-auth/admin-auth.guard';
import { HouseLedgerQueryDto, HouseMovementsQueryDto, HouseSummaryQueryDto } from './dtos/house-treasury.dto';
import { HouseTreasuryService } from './house-treasury.service';

@Controller('admin/house-treasury')
@AdminRoute()
@UseGuards(AdminAuthGuard)
export class HouseTreasuryController {
  constructor(private readonly treasury: HouseTreasuryService) {}

  @Get('summary')
  summary(@Query() query: HouseSummaryQueryDto) {
    return this.treasury.getSummary(query);
  }

  /** V2 ledger movements of the house account (fees, adjustments, audit refunds). */
  @Get('movements')
  movements(@Query() query: HouseMovementsQueryDto) {
    return this.treasury.movements(query);
  }

  /** Pre-V2 house ledger, read only. */
  @Get('ledger')
  list(@Query() query: HouseLedgerQueryDto) {
    return this.treasury.list(query);
  }

  @Get('ledger/:id')
  detail(@Param('id') id: string) {
    return this.treasury.getById(id);
  }
}
