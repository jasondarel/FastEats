import express from "express";
import cors from "cors";
import OrderRoutes from "./routes/OrderRoutes.js";
import envInit from "./config/envInit.js";

envInit();

export const getAllowedOrigins = () =>
  [process.env.CLIENT_URL, process.env.DOMAIN_URL].filter(Boolean);

export const createApp = () => {
  const app = express();

  app.use(
    cors({
      origin: getAllowedOrigins(),
      credentials: true,
      methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
    })
  );

  app.use(express.json());
  app.use(OrderRoutes);

  return app;
};

export default createApp;
