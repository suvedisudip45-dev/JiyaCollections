import { createSmtpEmailProvider } from "./smtpEmailProvider.js";
import { createEmailJsEmailProvider } from "./emailJsEmailProvider.js";
import { createSparrowSmsProvider } from "./sparrowSmsProvider.js";

export const createNotificationProviders = ({ config, fetchImpl, createTransport }) => {
  const emailProvider = config.email.provider === "EMAILJS"
    ? createEmailJsEmailProvider({ config: config.email, fetchImpl })
    : createSmtpEmailProvider({ config: config.email, createTransport });
  return {
    sms: createSparrowSmsProvider({ config: config.sms, fetchImpl }),
    email: emailProvider,
  };
};
