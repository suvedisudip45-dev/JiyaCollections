import { NotificationProviderError } from "../providerError.js";
import { logger } from "../../utils/logger.js";

const recipientForLog = (recipient) => {
  const value = String(recipient || "").trim();
  if (value.includes("@")) {
    const [local, domain] = value.split("@");
    return `${local.slice(0, 1)}***@${domain || "unknown"}`;
  }
  return "[masked]";
};

export const createEmailJsEmailProvider = ({ config, fetchImpl = globalThis.fetch }) => {
  if (!config.enabled) {
    return {
      send: async () => {
        throw new NotificationProviderError("Email sending is disabled.", { code: "EMAIL_DISABLED", category: "CONFIGURATION" });
      },
      close: () => {},
    };
  }

  const send = async ({ to, subject, text, html }) => {
    if (!String(to || "").trim() || (!text && !html)) {
      logger.error("EmailJS request rejected before provider call.", {
        provider: "EMAILJS",
        code: "EMAIL_INPUT_INVALID",
        recipient: recipientForLog(to),
      });
      throw new NotificationProviderError("Email recipient and body are required.", { code: "EMAIL_INPUT_INVALID", category: "PERMANENT" });
    }
    const passcode = String(text || "").match(/\b\d{4,10}\b/)?.[0] || "";
    const expiryMinutesMatch = String(text || "").match(/expires in (\d+) minutes/i);
    const expiryMinutes = expiryMinutesMatch ? Number(expiryMinutesMatch[1]) : (Number(config.expiryMinutes || 5) || 5);
    const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000);
    const time = `${expiresAt.toLocaleString("en-US", {
      timeZone: "UTC",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    })}`;
    const body = {
      service_id: config.serviceId,
      template_id: config.templateId,
      user_id: config.publicKey,
      ...(config.privateKey ? { accessToken: config.privateKey } : {}),
      template_params: {
        email: String(to).trim(),
        to_email: String(to).trim(),
        recipient: String(to).trim(),
        subject: String(subject || ""),
        otp: passcode,
        passcode,
        time,
        message: String(text || html || ""),
        text: String(text || ""),
        html: String(html || ""),
      },
    };

    try {
      logger.info("EmailJS provider request started.", {
        provider: "EMAILJS",
        recipient: recipientForLog(to),
        templateConfigured: Boolean(config.templateId),
        serviceConfigured: Boolean(config.serviceId),
        publicKeyConfigured: Boolean(config.publicKey),
        privateKeyConfigured: Boolean(config.privateKey),
      });
      const response = await fetchImpl("https://api.emailjs.com/api/v1.0/email/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const responseText = await response.text();
      if (!response.ok) {
        logger.error("EmailJS provider rejected the request.", {
          provider: "EMAILJS",
          httpStatus: response.status,
          providerCode: `EMAILJS_${response.status}`,
          recipient: recipientForLog(to),
        });
        throw new NotificationProviderError("EmailJS did not accept the message.", {
          code: `EMAILJS_${response.status}`,
          category: response.status >= 500 || response.status === 429 ? "TRANSIENT" : "PERMANENT",
          retryable: response.status >= 500 || response.status === 429,
          httpStatus: response.status,
        });
      }
      logger.info("EmailJS provider accepted the request.", {
        provider: "EMAILJS",
        httpStatus: response.status,
        recipient: recipientForLog(to),
      });
      return {
        provider: "EMAILJS",
        status: "ACCEPTED",
        providerMessageId: responseText || null,
        providerStatus: "EMAILJS_ACCEPTED",
      };
    } catch (error) {
      if (error instanceof NotificationProviderError) throw error;
      logger.error("EmailJS provider request failed.", {
        provider: "EMAILJS",
        errorName: error?.name || "UnknownError",
        errorCode: error?.code || "EMAILJS_REQUEST_FAILED",
        errorMessage: error?.message || "EmailJS request failed.",
      });
      throw new NotificationProviderError("EmailJS request failed.", {
        code: "EMAILJS_REQUEST_FAILED",
        category: "UNKNOWN",
        retryable: false,
      });
    }
  };

  return { send, close: () => {} };
};
