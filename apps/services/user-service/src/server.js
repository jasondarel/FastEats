import logger from "./config/loggerInit.js";
import envInit from "./config/envInit.js";
import createApp from "./app.js";
import { rabbitMQInit } from "./config/rabbitMQInit.js";
import { redisInit } from "./config/redisInit.js";
import { createDatabase, testDatabase } from "./config/dbInit.js";

envInit();
logger.info(`Using ${process.env.NODE_ENV} mode`);

const app = createApp();
const PORT = process.env.PORT || 5002;
logger.info(`${process.env.SERVICE_NAME || "User/Auth Service"} running on port ${PORT}`);

(async () => {
  try {
    await createDatabase();
    await testDatabase();
    await redisInit();
    await rabbitMQInit();
    logger.info("✅ Database, Redis, and RabbitMQ initialized successfully");

    app.listen(PORT, () => {
      logger.info(`🚀 Server running on http://localhost:${PORT}`);
    });
  } catch (error) {
    logger.error("❌ Error initializing services:", error);
  }
})();