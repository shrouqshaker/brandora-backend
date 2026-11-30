import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { AuthScope } from '../auth/auth-policy';
import { DashboardService } from './dashboard.service';
import { DashboardQueryDto } from './dto/dashboard-query.dto';

/** The owner's numbers: 4 KPIs, the revenue trend and the top products. Read only. */
@Controller('businesses/:businessId/dashboard')
@AuthScope('params')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get()
  get(
    @Param('businessId', new ParseUUIDPipe()) businessId: string,
    @Query() query: DashboardQueryDto,
  ) {
    return this.dashboard.summary(businessId, query.range);
  }
}
