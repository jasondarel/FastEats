import app from "./app.js";
import logger from "./src/config/loggerInit.js";

const PORT = process.env.AI_SERVER_PORT || process.env.PORT || 5055;
const server = app.listen(PORT, () => {
  logger.info(`AI assistant server running on port ${PORT}`);
});

const gracefulShutdown = (signal) => {
  logger.info(`Received ${signal}. Closing AI assistant server...`);
  server.close(() => {
    logger.info("AI assistant server closed");
    process.exit(0);
  });
};

["SIGINT", "SIGTERM", "SIGUSR2"].forEach((signal) => {
  process.on(signal, () => gracefulShutdown(signal));
});

export default app;