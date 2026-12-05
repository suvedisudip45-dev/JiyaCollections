import api, { backendUrl } from "./client";
import { encryptPassword } from "./passwordEncryption";

export const authApi = {
  login: async (email, password) => {
    const passwordEnvelope = await encryptPassword(password, "AUTH_LOGIN", backendUrl);
    return api.post("/api/auth/login", {
      email: email.trim().toLowerCase(),
      targetPortal: "MARKETING_PARTNER",
      passwordEnvelope,
    });
  },

  sendTwoFactorCode: (challengeId, method) => api.post("/api/auth/2fa/send", { challengeId, method }),
  resendTwoFactorCode: (challengeId) => api.post("/api/auth/2fa/resend", { challengeId }),
  verifyTwoFactorCode: (challengeId, otp) => api.post("/api/auth/2fa/verify", { challengeId, otp }),

  getProfile: () => api.get("/api/marketing-cards/partner/profile"),

  signup: async ({ password, ...payload }) => {
    const passwordEnvelope = await encryptPassword(password, "PARTNER_SIGNUP", backendUrl);
    return api.post("/api/marketing-cards/partner/signup", { ...payload, passwordEnvelope });
  },
};
