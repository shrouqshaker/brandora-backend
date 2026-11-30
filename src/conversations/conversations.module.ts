import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CustomersModule } from '../customers/customers.module';
import { MessagesModule } from '../messages/messages.module';
import { WhatsAppSenderModule } from '../whatsapp/whatsapp-sender.module';
import { ConversationsController } from './conversations.controller';
import { ConversationsAiStore } from './conversations-ai.store';
import { ConversationsService } from './conversations.service';
import { CustomerCheckoutService } from './customer-checkout.service';

@Module({
  imports: [
    PrismaModule,
    CustomersModule,
    MessagesModule,
    WhatsAppSenderModule,
  ],
  controllers: [ConversationsController],
  providers: [
    ConversationsService,
    ConversationsAiStore,
    CustomerCheckoutService,
  ],
  exports: [ConversationsService, ConversationsAiStore],
})
export class ConversationsModule {}
