import nodemailer from "nodemailer";
import logger from "./loggerInit.js";

/**
 * Builds a nodemailer transporter supporting:
 * - `EMAIL_TRANSPORT=json` (no-op JSON transport for stress tests)
 * - `SMTP_HOST` / `SMTP_PORT` (e.g. Mailpit / MailHog)
 * - Default Gmail transport using `EMAIL_USER` & `EMAIL_PASSWORD`
 */
export const createMailTransporter = () => {
  const mode = (process.env.EMAIL_TRANSPORT || "smtp").toLowerCase();

  if (mode === "json") {
    logger.info("📧 Using nodemailer jsonTransport (no external SMTP)");
    return nodemailer.createTransport({ jsonTransport: true });
  }

  if (process.env.SMTP_HOST) {
    const port = Number(process.env.SMTP_PORT || 1025);
    const secure = process.env.SMTP_SECURE === "true";
    const auth =
      process.env.EMAIL_USER && process.env.EMAIL_PASSWORD
        ? { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASSWORD }
        : undefined;

    logger.info(`📧 Using custom SMTP transport ${process.env.SMTP_HOST}:${port}`);
    return nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure,
      ...(auth ? { auth } : {}),
    });
  }

  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASSWORD) {
    logger.error("❌ ERROR: Missing EMAIL_USER or EMAIL_PASSWORD in .env");
    process.exit(1);
  }

  return nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASSWORD,
    },
  });
};
