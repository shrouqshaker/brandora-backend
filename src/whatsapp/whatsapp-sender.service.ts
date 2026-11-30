import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma/client';
import {
  characterCount,
  MESSAGE_MAX_CHARACTERS,
} from '../messages/message-limits';
import {
  MessagesService,
  messageSelect,
  MessageView,
  SendResult,
} from '../messages/messages.service';
import { PrismaService } from '../prisma/prisma.service';
import { maskPhone } from './mask-phone';
import { WhatsAppConnectionsService } from './whatsapp-connections.service';
import { WhatsAppSettings } from './whatsapp-settings';

/** Why a send did not work, and whether another try is safe. */
export class SendFailure extends Error {
  constructor(
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
    this.name = 'SendFailure';
  }
}

/** Network errors that happen before anything reaches Meta. */
const NEVER_REACHED_META = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/**
 * fetch() threw, so Meta did not answer. Another try is safe only when the
 * connection never opened: after a timeout Meta may have sent it already.
 */
function noAnswer(error: unknown): SendFailure {
  const code = (error as { cause?: { code?: unknown } }).cause?.code;
  const name = typeof code === 'string' ? code : (error as Error)?.name;
  return new SendFailure(
    `no answer from Meta (${name ?? 'unknown'})`,
    typeof code === 'string' && NEVER_REACHED_META.has(code),
  );
}

/**
 * The only place that sends WhatsApp messages. Order: store PENDING -> send
 * -> SENT (with WhatsApp's id) or FAILED. So there is always a record, even
 * when Meta says no. Meta problems never throw: the message becomes FAILED.
 *
 * Retry policy: another try only when Meta surely did not take the message
 * (429, 5xx, or no connection at all). 3 tries at most: now, +30 s, +2 min
 * (ReplyRecoveryService runs the later ones). Anything else, a timeout
 * included (Meta may have sent it), is FAILED at once: a customer may miss
 * a reply, but never gets the same one twice.
 */
@Injectable()
export class WhatsAppSenderService {
  private readonly logger = new Logger('WhatsAppSender');

  constructor(
    private readonly prisma: PrismaService,
    private readonly messages: MessagesService,
    private readonly connections: WhatsAppConnectionsService,
    private readonly settings: WhatsAppSettings,
  ) {}

  enqueue(
    tx: Prisma.TransactionClient,
    input: Parameters<MessagesService['createOutbound']>[0],
  ) {
    return this.messages.createOutbound(input, tx);
  }

  /** A new AI or owner message: store it, then send it. */
  async send(input: {
    businessId: string;
    conversationId: string;
    senderType: 'AI' | 'OWNER';
    content: string;
    aiMeta?: Prisma.InputJsonValue;
  }): Promise<MessageView> {
    const message = await this.messages.createOutbound(input);
    return this.deliver(input.businessId, message.id);
  }

  /**
   * Sends a message that is already stored as PENDING. Safe to call twice:
   * only the caller that claims the message sends it.
   */
  async deliver(businessId: string, messageId: string): Promise<MessageView> {
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, businessId },
      select: {
        ...messageSelect,
        conversation: { select: { customer: { select: { phone: true } } } },
      },
    });
    if (!message) throw new Error(`Message ${messageId} not found`);
    const { conversation, ...view } = message;
    if (view.status !== 'PENDING') return view; // sent (or failed) before
    const attempt = await this.messages.claimForSending(businessId, view.id);
    if (attempt === null) return view; // being sent now, or waits for its next try

    let result: SendResult = 'FAILED';
    const phone = conversation.customer.phone;
    try {
      const from = await this.connections.activePhoneNumberIdFor(businessId);
      if (!from)
        throw new SendFailure(
          'no active WhatsApp number for this business',
          false,
        );
      if (characterCount(view.content) > MESSAGE_MAX_CHARACTERS)
        throw new SendFailure(
          `longer than ${MESSAGE_MAX_CHARACTERS} characters`,
          false,
        );
      result = {
        externalMessageId: await this.post(from, phone, view.content),
      };
    } catch (error: unknown) {
      const retry = error instanceof SendFailure && error.retry;
      if (retry) result = 'RETRY';
      const reason = error instanceof Error ? error.message : 'unknown error';
      this.logger.warn(
        `Message to ${maskPhone(phone)} not sent (try ${attempt}${retry ? ', will try again' : ''}): ${reason}`,
      );
    }
    return this.messages.markSendResult(businessId, view.id, result, attempt);
  }

  /** One text message through Meta's Cloud API. Returns WhatsApp's id (wamid). */
  private async post(
    phoneNumberId: string,
    to: string,
    body: string,
  ): Promise<string> {
    const { dryRun, accessToken, graphVersion } = this.settings.sending();
    if (dryRun) {
      this.logger.log(
        `[dry run] ${characterCount(body)} characters to ${maskPhone(to)}`,
      );
      return `dryrun-${randomUUID()}`;
    }
    const response = await fetch(
      `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`,
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to,
          type: 'text',
          text: { preview_url: false, body },
        }),
      },
    ).catch((error: unknown) => {
      throw noAnswer(error);
    });
    const json = (await response.json().catch(() => ({}))) as {
      messages?: { id?: unknown }[];
      error?: { code?: unknown; message?: unknown };
    };
    const id = json.messages?.[0]?.id;
    if (!response.ok || typeof id !== 'string')
      // 429 = too many messages, 5xx = Meta's own problem: nothing was sent.
      throw new SendFailure(
        `Meta answered ${response.status} (${String(json.error?.code ?? '')}) ${String(json.error?.message ?? '')}`.trim(),
        response.status === 429 || response.status >= 500,
      );
    return id;
  }
}
