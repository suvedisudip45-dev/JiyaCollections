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

export const createBrevoEmailProvider = ({ config, fetchImpl = globalThis.fetch }) => {
  if (!config.enabled) {
    return {
      send: async () => {
        throw new NotificationProviderError("Email sending is disabled.", { code: "EMAIL_DISABLED", category: "CONFIGURATION" });
      },
      close: () => {},
    };
  }

  const send = async ({ to, subject, text, html }) => {
    if (!String(to || "").trim() || !String(subject || "").trim() || (!text && !html)) {
      throw new NotificationProviderError("Email recipient, subject, and body are required.", {
        code: "EMAIL_INPUT_INVALID",
        category: "PERMANENT",
      });
    }

    const body = {
      sender: {
        email: config.brevoSenderEmail,
        ...(config.brevoSenderName ? { name: config.brevoSenderName } : {}),
      },
      to: [{ email: String(to).trim() }],
      subject: String(subject),
      ...(text ? { textContent: String(text) } : {}),
      ...(html ? { htmlContent: String(html) } : {}),
    };

    try {
      const response = await fetchImpl("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          "api-key": config.brevoApiKey,
          "Content-Type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
      });
      const responseText = await response.text();
      let responseBody = null;
      try {
        responseBody = responseText ? JSON.parse(responseText) : null;
      } catch {}

      if (!response.ok) {
        const transient = response.status === 429 || response.status >= 500;
        logger.error("Brevo provider rejected the request.", {
          provider: "BREVO",
          httpStatus: response.status,
          recipient: recipientForLog(to),
        });
        throw new NotificationProviderError("Brevo did not accept the message.", {
          code: `BREVO_${response.status}`,
          category: transient ? "TRANSIENT" : "PERMANENT",
          retryable: transient,
          httpStatus: response.status,
        });
      }

      logger.info("Brevo provider accepted the message.", {
        provider: "BREVO",
        httpStatus: response.status,
        recipient: recipientForLog(to),
      });
      return {
        provider: "BREVO",
        status: "ACCEPTED",
        providerMessageId: responseBody?.messageId || null,
        providerStatus: "BREVO_ACCEPTED",
      };
    } catch (error) {
      if (error instanceof NotificationProviderError) throw error;
      logger.error("Brevo provider request failed.", {
        provider: "BREVO",
        errorName: error?.name || "UnknownError",
      });
      throw new NotificationProviderError("Brevo request failed.", {
        code: "BREVO_REQUEST_FAILED",
        category: "UNKNOWN",
        retryable: false,
      });
    }
  };

  return { send, close: () => {} };
};
