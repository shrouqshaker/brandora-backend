import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ImportsModule } from './imports/imports.module';
import { InventoryModule } from './inventory/inventory.module';
import { BusinessesModule } from './businesses/businesses.module';
import { CategoriesModule } from './categories/categories.module';
import { ProductsModule } from './products/products.module';
import { VariantsModule } from './variants/variants.module';
import { AuthModule } from './auth/auth.module';
import { AppLinksController } from './app-links.controller';
import { AiModule } from './ai/ai.module';
import { CustomersModule } from './customers/customers.module';
import { ConversationsModule } from './conversations/conversations.module';
import { WhatsAppModule } from './whatsapp/whatsapp.module';
import { OrdersModule } from './orders/orders.module';
import { DashboardModule } from './dashboard/dashboard.module';

@Module({
  controllers: [AppLinksController],
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: (env: Record<string, unknown>) => {
        const url = env.DATABASE_URL;
        if (typeof url !== 'string' || !/^postgres(ql)?:\/\//.test(url)) {
          throw new Error('DATABASE_URL must be a PostgreSQL connection URL.');
        }
        const port = Number(env.PORT ?? 3000);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error('PORT must be an integer between 1 and 65535.');
        }
        return { ...env, PORT: port };
      },
    }),
    ImportsModule,
    InventoryModule,
    BusinessesModule,
    CategoriesModule,
    ProductsModule,
    VariantsModule,
    AuthModule,
    AiModule,
    CustomersModule,
    ConversationsModule,
    WhatsAppModule,
    OrdersModule,
    DashboardModule,
  ],
})
export class AppModule {}
