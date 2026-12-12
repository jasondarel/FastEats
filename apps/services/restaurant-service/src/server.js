import logger from "./config/loggerInit.js";
import envInit from "./config/envInit.js";
import createApp from "./app.js";
import { createDatabase, testDatabase } from "./config/dbInit.js";

envInit();
logger.info(`Using ${process.env.NODE_ENV} mode`);

const app = createApp();
const PORT = process.env.PORT;


(async () => {
  try {
    await createDatabase();
    await testDatabase();
    logger.info("✅ Database, Redis, and RabbitMQ initialized successfully");
    app.listen(PORT, () => {
      logger.info(`🚀 Server running on http://localhost:${PORT}`);
    });
  } catch (error) {
    logger.error("❌ Error initializing services:", error);
  }
})();
