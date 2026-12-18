/* eslint-disable react/prop-types */
/* eslint-disable no-unused-vars */
import React, { useEffect, useState } from "react";
import axios from "axios";
import { backendUrl } from "../App";
import { toast } from "react-toastify";
import { storeAuthTokens } from "../auth/tokenStorage";
import { encryptPassword, getPasswordPolicyError } from "../utils/passwordEncryption";
import { useBranding } from "../context/BrandingContext";

const formatCountdown = (seconds) => `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

const Login = ({ setToken }) => {
  const { storeName, logoImage } = useBranding();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [step, setStep] = useState("credentials");
  const [challenge, setChallenge] = useState(null);
  const [method, setMethod] = useState("");
  const [otp, setOtp] = useState("");
  const [loading, setLoading] = useState(false);
  const [expiresAt, setExpiresAt] = useState("");
  const [resendAvailableAt, setResendAvailableAt] = useState("");
  const [clock, setClock] = useState(0);
  const [resetStep, setResetStep] = useState("");
  const [resetMethod, setResetMethod] = useState("EMAIL");
  const [resetPhone, setResetPhone] = useState("");
  const [resetChallengeId, setResetChallengeId] = useState("");
  const [resetOtp, setResetOtp] = useState("");
  const [resetOtpLength, setResetOtpLength] = useState(8);
  const [resetTfaToken, setResetTfaToken] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [resetError, setResetError] = useState("");

  useEffect(() => {
    const updateClock = () => setClock(Date.now());
    updateClock();
    const timer = window.setInterval(updateClock, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const secondsUntil = (timestamp) => Math.max(0, Math.ceil((Date.parse(timestamp || "") - clock) / 1000) || 0);
  const expiresIn = secondsUntil(expiresAt);
  const resendIn = secondsUntil(resendAvailableAt);

  const onSubmitHandler = async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      if (step === "credentials") {
        const passwordEnvelope = await encryptPassword(password, "AUTH_LOGIN", backendUrl);
        const response = await axios.post(backendUrl + "/api/auth/login", {
          email: email.trim().toLowerCase(),
          targetPortal: "ADMIN",
          passwordEnvelope,
        }, { withCredentials: true });
        if (response.data.requiresTwoFactor) {
          setChallenge(response.data);
          setMethod(response.data.availableMethods?.[0] || "");
          setStep("method");
          return;
        }
        if (response.data.success && (response.data.accessToken || response.data.token)) {
          setToken(storeAuthTokens(response.data));
          return;
        }
        throw new Error(response.data.message || "Authentication failed.");
      }

      if (step === "method") {
        const response = await axios.post(`${backendUrl}/api/auth/admin/2fa/send`, {
          challengeId: challenge.challengeId,
          method,
        });
        if (!response.data?.success) throw new Error(response.data?.message || "Could not queue verification code.");
        toast.info(response.data.message || "Verification code queued for delivery.");
        setExpiresAt(response.data.expiresAt);
        setResendAvailableAt(response.data.resendAvailableAt);
        setStep("otp");
        return;
      }

      const response = await axios.post(`${backendUrl}/api/auth/admin/2fa/verify`, {
        challengeId: challenge.challengeId,
        otp,
      }, { withCredentials: true });
      if (!response.data?.success || !(response.data.accessToken || response.data.token)) {
        throw new Error(response.data?.message || "Invalid or expired verification code.");
      }
      setToken(storeAuthTokens(response.data));
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Authentication failed.");
    } finally {
      setLoading(false);
    }
  };

  const resendCode = async () => {
    setLoading(true);
    try {
      const response = await axios.post(`${backendUrl}/api/auth/2fa/resend`, {
        challengeId: challenge.challengeId,
      });
      setExpiresAt(response.data.expiresAt);
      setResendAvailableAt(response.data.resendAvailableAt);
      setOtp("");
      toast.info(response.data.message || "Verification code queued for delivery.");
    } catch (error) {
      toast.error(error.response?.data?.message || "A new code could not be sent.");
    } finally {
      setLoading(false);
    }
  };

  const submitPasswordReset = async (event) => {
    event.preventDefault();
    setResetError("");
    setLoading(true);
    try {
      if (resetStep === "request") {
        const response = await axios.post(`${backendUrl}/api/auth/password-reset/request`, {
          email: email.trim().toLowerCase(),
          phone: resetPhone,
          method: resetMethod,
          portal: "ADMIN",
        });
        setResetChallengeId(response.data.challengeId);
        setResetOtpLength(response.data.otpLength || 8);
        setResetStep("otp");
      } else if (resetStep === "otp") {
        const response = await axios.post(`${backendUrl}/api/auth/password-reset/verify`, {
          challengeId: resetChallengeId,
          otp: resetOtp,
          portal: "ADMIN",
        });
        setResetTfaToken(response.data.tfaToken);
        setResetStep("password");
      } else {
        const policyError = getPasswordPolicyError(newPassword);
        if (policyError) throw new Error(policyError);
        if (newPassword !== confirmPassword) throw new Error("New passwords do not match.");
        const [newPasswordEnvelope, confirmPasswordEnvelope] = await Promise.all([
          encryptPassword(newPassword, "PASSWORD_RESET_NEW", backendUrl),
          encryptPassword(confirmPassword, "PASSWORD_RESET_CONFIRM", backendUrl),
        ]);
        await axios.post(`${backendUrl}/api/auth/password-reset/complete`, {
          challengeId: resetChallengeId,
          tfaToken: resetTfaToken,
          newPasswordEnvelope,
          confirmPasswordEnvelope,
          portal: "ADMIN",
        });
        setResetStep("");
        toast.success("Password reset successfully.");
      }
    } catch (error) {
      setResetError(error.response?.data?.message || error.message || "Password recovery could not be completed.");
    } finally {
      setLoading(false);
    }
  };

  const restartLogin = () => {
    setChallenge(null);
    setMethod("");
    setOtp("");
    setExpiresAt("");
    setResendAvailableAt("");
    setStep("credentials");
  };

  return (
    <div className="min-h-screen flex items-center justify-center w-full bg-slate-50">
      <div className="bg-white shadow-lg rounded-2xl px-10 py-8 max-w-md w-full border border-slate-100">
        {/* Header */}
        <div className="mb-6 text-center">
          {logoImage
            ? <img src={logoImage} alt={`${storeName} logo`} className="mx-auto mb-3 h-14 w-14 rounded-full object-contain shadow" />
            : <div className="w-14 h-14 rounded-full bg-slate-900 text-white flex items-center justify-center text-xl font-bold mx-auto mb-3 shadow">{storeName.charAt(0).toUpperCase()}</div>}
          <h1 className="text-2xl font-bold text-slate-900">Admin Panel</h1>
          <p className="text-sm text-slate-500 mt-1">{storeName} Management Console</p>
        </div>

        {step === "credentials" && !resetStep && (
          <form onSubmit={onSubmitHandler} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Email Address</label>
              <input
                onChange={(e) => setEmail(e.target.value)}
                value={email}
                className="rounded-lg w-full px-3 py-2.5 border border-gray-300 outline-none focus:border-slate-600 focus:ring-1 focus:ring-slate-600 transition text-sm"
                type="email"
                autoComplete="username"
                placeholder="your@email.com"
                required
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Password</label>
              <input
                onChange={(e) => setPassword(e.target.value)}
                value={password}
                className="rounded-lg w-full px-3 py-2.5 border border-gray-300 outline-none focus:border-slate-600 focus:ring-1 focus:ring-slate-600 transition text-sm"
                type="password"
                autoComplete="current-password"
                placeholder="Enter your password"
                required
              />
            </div>
            <button disabled={loading} className="mt-2 w-full py-2.5 px-4 rounded-lg text-white bg-slate-900 hover:bg-slate-700 transition-all font-medium flex items-center justify-center gap-2 disabled:opacity-50" type="submit">
              {loading && <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />}
              Continue
            </button>
            <button type="button" onClick={() => { setResetError(""); setResetStep("request"); }} className="w-full text-sm font-medium text-slate-600 hover:text-slate-900">
              Forgot password?
            </button>
          </form>
        )}

        {resetStep && (
          <form onSubmit={submitPasswordReset} className="space-y-4">
            <h2 className="text-lg font-semibold text-slate-900">Reset password</h2>
            {resetError && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{resetError}</p>}
            {resetStep === "request" && (
              <>
                <div className="grid grid-cols-2 gap-2">
                  {["EMAIL", "SMS"].map((option) => (
                    <label key={option} className={`rounded-lg border p-2 text-center text-sm ${resetMethod === option ? "border-slate-800 bg-slate-50" : "border-slate-200"}`}>
                      <input className="mr-2" type="radio" checked={resetMethod === option} onChange={() => setResetMethod(option)} />{option === "EMAIL" ? "Email" : "SMS"}
                    </label>
                  ))}
                </div>
                {resetMethod === "SMS" && <input value={resetPhone} onChange={(e) => setResetPhone(e.target.value)} required placeholder="Registered mobile number" className="w-full rounded-lg border px-3 py-2.5 text-sm" />}
                <p className="text-xs text-slate-500">A code will be sent to the account registered for {email || "this email"}.</p>
              </>
            )}
            {resetStep === "otp" && (
              <input value={resetOtp} onChange={(e) => setResetOtp(e.target.value.replace(/\D/g, "").slice(0, resetOtpLength))} maxLength={resetOtpLength} required placeholder={`${resetOtpLength}-digit code`} className="w-full rounded-lg border px-3 py-3 text-center text-xl tracking-widest" />
            )}
            {resetStep === "password" && (
              <>
                <input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} required placeholder="New password" className="w-full rounded-lg border px-3 py-2.5" />
                <input type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} required placeholder="Confirm new password" className="w-full rounded-lg border px-3 py-2.5" />
              </>
            )}
            <button disabled={loading} className="w-full rounded-lg bg-slate-900 px-4 py-2.5 font-medium text-white disabled:opacity-50" type="submit">
              {loading ? "Please wait..." : resetStep === "request" ? "Send reset code" : resetStep === "otp" ? "Verify code" : "Set new password"}
            </button>
            <button type="button" onClick={() => setResetStep("")} className="w-full text-sm text-slate-500">Back to sign in</button>
          </form>
        )}

        {step === "method" && (
          <form onSubmit={onSubmitHandler} className="space-y-4">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">Verify it&apos;s you</h2>
              <p className="mt-1 text-sm text-slate-500">Choose where to receive your verification code.</p>
            </div>
            <div className="space-y-2">
              {challenge?.availableMethods?.map((availableMethod) => {
                const destination = availableMethod === "SMS" ? challenge.maskedPhone : challenge.maskedEmail;
                return (
                  <label key={availableMethod} className={`flex cursor-pointer items-center gap-3 rounded-lg border p-3 ${method === availableMethod ? "border-slate-800 bg-slate-50" : "border-slate-200"}`}>
                    <input type="radio" name="verification-method" value={availableMethod} checked={method === availableMethod} onChange={() => setMethod(availableMethod)} />
                    <span className="text-sm font-medium text-slate-800">{availableMethod === "SMS" ? "Text message" : "Email"}</span>
                    <span className="ml-auto break-all text-right text-xs text-slate-500">{destination}</span>
                  </label>
                );
              })}
            </div>
            <button disabled={loading || !method} className="w-full rounded-lg bg-slate-900 px-4 py-2.5 font-medium text-white disabled:opacity-50" type="submit">
              {loading ? "Queuing code..." : "Send verification code"}
            </button>
            <button className="w-full py-2 text-sm text-slate-500 hover:text-slate-900" type="button" onClick={restartLogin}>Back to sign in</button>
          </form>
        )}

        {step === "otp" && (
          <form onSubmit={onSubmitHandler} className="space-y-4">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">Enter verification code</h2>
              <p className="mt-1 text-sm text-slate-500">Sent to {method === "SMS" ? challenge?.maskedPhone : challenge?.maskedEmail}</p>
            </div>
            <input
              value={otp}
              onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, challenge?.codeLength || 6))}
              className="w-full rounded-lg border border-gray-300 px-3 py-3 text-center text-xl tracking-[0.3em] outline-none focus:border-slate-600 focus:ring-1 focus:ring-slate-600"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={challenge?.codeLength || 6}
              autoFocus
              aria-label="Verification code"
              required
            />
            <div className="flex items-center justify-between border-y border-slate-100 py-3 text-sm">
              <span className="text-slate-500">{expiresIn ? "Code expires in" : "Code expired"}</span>
              <span aria-live="polite" className={`font-mono font-semibold ${expiresIn ? "text-slate-900" : "text-red-700"}`}>{expiresIn ? formatCountdown(expiresIn) : "00:00"}</span>
            </div>
            <button disabled={loading || otp.length !== (challenge?.codeLength || 6) || expiresIn === 0} className="w-full rounded-lg bg-slate-900 px-4 py-2.5 font-medium text-white disabled:opacity-50" type="submit">
              {loading ? "Verifying..." : "Verify and sign in"}
            </button>
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="text-slate-500">Didn&apos;t receive the code?</span>
              <button type="button" onClick={resendCode} disabled={loading || resendIn > 0} className="font-semibold text-slate-800 hover:text-slate-600 disabled:text-slate-400">
                {resendIn > 0 ? `Resend in ${formatCountdown(resendIn)}` : "Resend code"}
              </button>
            </div>
            <button className="w-full py-2 text-sm text-slate-500 hover:text-slate-900" type="button" onClick={restartLogin}>Start again</button>
          </form>
        )}

        <p className="text-xs text-slate-400 text-center mt-5">
          Credentials encrypted with AES-256 in transit
        </p>
      </div>
    </div>
  );
};

export default Login;
