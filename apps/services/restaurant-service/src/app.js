import express from "express";
import cors from "cors";
import { fileURLToPath } from "url";
import { dirname } from "path";
import path from "path";
import { restaurantRoutes } from "./route/restaurantRoutes.js";
import { menuRoutes } from "./route/menuRoutes.js";
import envInit from "./config/envInit.js";

envInit();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const createApp = () => {
  const app = express();

  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(
    cors({
      origin: [process.env.CLIENT_URL, process.env.DOMAIN_URL],
      methods: ["GET", "POST", "PUT", "DELETE", "PATCH"],
      allowedHeaders: ["Content-Type", "Authorization"],
      credentials: true,
    })
  );
  app.use("/uploads/menu", express.static(path.join(__dirname, "uploads", "menu")));
  app.use(
    "/uploads/restaurant",
    express.static(path.join(__dirname, "uploads", "restaurant"))
  );
  app.use("/", restaurantRoutes);
  app.use("/", menuRoutes);

  return app;
};

export default createApp;
