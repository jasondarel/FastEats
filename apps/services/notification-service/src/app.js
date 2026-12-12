import express from "express";

export const createApp = () => {
  const app = express();
  app.use(express.json());

  app.get("/", (req, res) => {
    res.send("📩 Email Verification Consumer Running...");
  });

  return app;
};

const app = createApp();
export default app;
