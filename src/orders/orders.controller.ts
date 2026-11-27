import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { AuthScope, CurrentUser, Identity } from '../auth/auth-policy';
import { ApproveOrderDto } from './dto/approve-order.dto';
import { CreateOrderDto } from './dto/create-order.dto';
import { EditOrderDto } from './dto/edit-order.dto';
import { ListOrdersDto } from './dto/list-orders.dto';
import { CancelOrderDto } from './dto/cancel-order.dto';
import { RejectOrderDto } from './dto/reject-order.dto';
import { OrdersService } from './orders.service';

@Controller('businesses/:businessId/orders')
@AuthScope('params')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  /** 201 = made now, 200 = this message already has an order (returned as is). */
  @Post()
  async create(
    @Param('businessId', new ParseUUIDPipe()) businessId: string,
    @CurrentUser() user: Identity,
    @Body() dto: CreateOrderDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { order, created } = await this.orders.create(
      businessId,
      user.id,
      dto,
    );
    res.status(created ? 201 : 200);
    return order;
  }

  @Get()
  list(
    @Param('businessId', new ParseUUIDPipe()) businessId: string,
    @Query() query: ListOrdersDto,
  ) {
    return this.orders.list(businessId, query);
  }

  @Get(':orderId')
  getOne(
    @Param('businessId', new ParseUUIDPipe()) businessId: string,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
  ) {
    return this.orders.getOne(businessId, orderId);
  }

  @Patch(':orderId')
  edit(
    @Param('businessId', new ParseUUIDPipe()) businessId: string,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Body() dto: EditOrderDto,
  ) {
    return this.orders.edit(businessId, orderId, dto);
  }

  @Post(':orderId/approve')
  @HttpCode(200)
  approve(
    @Param('businessId', new ParseUUIDPipe()) businessId: string,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @CurrentUser() user: Identity,
    @Body() dto: ApproveOrderDto,
  ) {
    return this.orders.approve(
      businessId,
      orderId,
      user.id,
      dto.acceptCurrentPrices === true,
      dto.expectedVersion,
    );
  }

  @Post(':orderId/complete')
  @HttpCode(200)
  complete(
    @Param('businessId', new ParseUUIDPipe()) businessId: string,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @CurrentUser() user: Identity,
  ) {
    return this.orders.complete(businessId, orderId, user.id);
  }

  @Post(':orderId/cancel')
  @HttpCode(200)
  cancel(
    @Param('businessId', new ParseUUIDPipe()) businessId: string,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @CurrentUser() user: Identity,
    @Body() dto: CancelOrderDto,
  ) {
    return this.orders.cancel(businessId, orderId, user.id, dto);
  }

  @Post(':orderId/reject')
  @HttpCode(200)
  reject(
    @Param('businessId', new ParseUUIDPipe()) businessId: string,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Body() dto: RejectOrderDto,
  ) {
    return this.orders.reject(businessId, orderId, dto.reason);
  }
}
