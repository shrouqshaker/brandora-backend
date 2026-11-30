import { IsIn, IsOptional } from 'class-validator';
import { DASHBOARD_RANGES, type DashboardRange } from '../cairo-time';

export class DashboardQueryDto {
  /** today | 7d | 30d | 12m. Default 7d. Anything else is 400 VALIDATION_ERROR. */
  @IsOptional()
  @IsIn(DASHBOARD_RANGES)
  range: DashboardRange = '7d';
}
