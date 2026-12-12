import express from "express";
import cors from "cors";
import fileUpload from "express-fileupload";
import session from "express-session";
import passport from "./config/passportInit.js";
import userRoutes from "./route/userRoute.js";
import envInit from "./config/envInit.js";

envInit();

export const createApp = () => {
  const app = express();

  app.use(
    cors({
      origin: [process.env.CLIENT_URL, process.env.DOMAIN_URL],
    })
  );
  app.use(fileUpload());
  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ limit: "10mb", extended: true }));
  app.use(
    session({
      secret: process.env.SESSION_SECRET || "test-session-secret",
      resave: false,
      saveUninitialized: false,
      cookie: { secure: false },
    })
  );
  app.use(passport.initialize());
  app.use(passport.session());
  app.use("/", userRoutes);

  return app;
};

export default createApp;
