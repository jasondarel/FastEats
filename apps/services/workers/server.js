import setupOrderExpiryCron from "./redis/order-service/order-expiry-cron.js";
import setupOrderExpiryListener from "./redis/order-service/order-expiry-listener.js";
import setupOutboxPublisher from "./rabbitmq/order-service/outbox-publisher.js";
import { startPaymentCreateWorker } from "./rabbitmq/order-service/paymentCreateWorker.js";
import { startPaymentSettledWorker } from "./rabbitmq/order-service/paymentSettledWorker.js";
import { startOrderDeliveringWorker } from "./rabbitmq/order-service/orderDeliveringWorker.js";
import { startOrderCompletedWorker } from "./rabbitmq/order-service/orderCompletedWorker.js";
import { startMidtransCancelWorker } from "./rabbitmq/order-service/midtransCancelWorker.js";
import {
  rabbitMQInit,
  onRabbitMQReady,
  createConsumerChannel,
} from "./config/rabbitMQInit.js";
import { redisInit } from "./config/redisInit.js";
import logger from "./config/loggerInit.js";

const ORDER_CONSUMERS = [
  startPaymentCreateWorker,
  startPaymentSettledWorker,
  startOrderDeliveringWorker,
  startOrderCompletedWorker,
  startMidtransCancelWorker,
];

(async () => {
  redisInit();
  setupOrderExpiryCron();
  setupOrderExpiryListener();
  setupOutboxPublisher();

  for (const startConsumer of ORDER_CONSUMERS) {
    onRabbitMQReady(async () => {
      const consumerChannel = await createConsumerChannel();
      return startConsumer(consumerChannel);
    });
  }

  await rabbitMQInit();
  logger.info("✅ Workers service initialized");
})();
