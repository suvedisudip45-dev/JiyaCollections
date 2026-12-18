import { createSmtpEmailProvider } from "./smtpEmailProvider.js";
import { createEmailJsEmailProvider } from "./emailJsEmailProvider.js";
import { createSparrowSmsProvider } from "./sparrowSmsProvider.js";
import { logger } from "../../utils/logger.js";

export const createNotificationProviders = ({ config, fetchImpl, createTransport }) => {
  logger.info("Notification email provider selected.", {
    provider: config.email.provider || "UNKNOWN",
    enabled: Boolean(config.email.enabled),
  });
  const emailProvider = config.email.provider === "EMAILJS"
    ? createEmailJsEmailProvider({ config: config.email, fetchImpl })
    : createSmtpEmailProvider({ config: config.email, createTransport });
  return {
    sms: createSparrowSmsProvider({ config: config.sms, fetchImpl }),
    email: emailProvider,
  };
};
