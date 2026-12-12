import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";
import { chatRoutes } from "./route/chatRoutes.js";
import envInit from "./config/envInit.js";

envInit();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const createApp = () => {
  const app = express();
  app.use(express.json());
  app.use("/uploads/chat", express.static(path.join(__dirname, "uploads", "chat")));
  app.use(express.urlencoded({ extended: true }));
  app.use(
    cors({
      origin: [process.env.CLIENT_URL],
      methods: ["GET", "POST", "PUT", "DELETE", "PATCH"],
      allowedHeaders: ["Content-Type", "Authorization"],
      credentials: true,
    })
  );
  app.use("/", chatRoutes);
  return app;
};

const app = createApp();
export default app;
