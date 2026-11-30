import {
  IsBoolean,
  IsOptional,
  IsInt,
  Min,
  Max,
  ValidateIf,
} from 'class-validator';

export class ApproveOrderDto {
  @ValidateIf((_object, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(2147483646)
  expectedVersion?: number;

  /**
   * Optional. A price changed since the order was made: false (default) =
   * 409 ORDER_PRICE_CHANGED and nothing changes; true = approve at today's
   * prices (the order keeps them as its new price snapshot).
   */
  @IsOptional()
  @IsBoolean()
  acceptCurrentPrices?: boolean;
}
