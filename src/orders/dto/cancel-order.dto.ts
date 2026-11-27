import { Equals, IsBoolean } from 'class-validator';
import { RejectOrderDto } from './reject-order.dto';
export class CancelOrderDto extends RejectOrderDto {
  @IsBoolean()
  @Equals(true)
  confirmRestock!: boolean;
}
