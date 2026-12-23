import { useContext, useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ShopContext } from "../context/ShopContext";
import axios from "axios";
import { toast } from "react-toastify";
import TermsAndConditionsModal from "../components/TermsAndConditionsModal";

import { sanitizeInput } from "../utils/sanitize";
import { storeAuthTokens } from "../auth/tokenStorage";
import PasswordResetFlow from "../components/PasswordResetFlow";
import { encryptPassword } from "../utils/passwordEncryption";

const isValidEmail = (val = "") => {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(val).trim());
};

const isValidNepalMobileNumber = (value = "") => {
  const digits = String(value || "").replace(/\D/g, "");
  const normalized = digits.replace(/^0+/, "").replace(/^977/, "");
  return /^9[78]\d{8}$/.test(normalized);
};

const GOOGLE_AUTH_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/user.phonenumbers.read",
  "https://www.googleapis.com/auth/user.gender.read",
].join(" ");

const getGoogleProfileFailureMessage = (error) => {
  if (error.response?.data?.message) return error.response.data.message;
  if (error.request) {
    return "Could not reach the login service. Check your connection and try again.";
  }
  return "Google login could not be completed. Please try again.";
};

const getGoogleRegistrationNotice = (message = "") => {
  const notice = String(message || "");
  return /google profile permission was not granted/i.test(notice) ? "" : notice;
};

const PasswordInput = ({ value, onChange, placeholder, required = false, className = "" }) => {
  const [showPassword, setShowPassword] = useState(false);

  return (
    <div className="relative w-full">
      <input
        onChange={onChange}
        value={value}
        type={showPassword ? "text" : "password"}
        className={`customer-password-input w-full px-3 py-2 pr-11 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black ${className}`}
        placeholder={placeholder}
        required={required}
      />
      <button
        type="button"
        onClick={() => setShowPassword((visible) => !visible)}
        className="absolute right-3 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-5 h-5 text-gray-500 hover:text-gray-800"
        aria-label={showPassword ? "Hide password" : "Show password"}
        aria-pressed={showPassword}
        title={showPassword ? "Hide password" : "Show password"}
      >
        {showPassword ? (
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
          </svg>
        ) : (
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
          </svg>
        )}
      </button>
    </div>
  );
};

const Login = () => {
  const [currentState, setCurrentState] = useState("Login");
  const {
    token,
    setToken,
    setCustomerProfile,
    setCustomerContactRequired,
    navigate,
    backendUrl,
    storefrontContent,
    setStorefrontContent,
  } = useContext(ShopContext);
  const location = useLocation();
  const redirectTo = location.state?.from || "/";

  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [gender, setGender] = useState("PREFER_NOT_TO_SAY");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [isTermsOpen, setIsTermsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [googleLoginLoading, setGoogleLoginLoading] = useState(false);
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [showExistingClient, setShowExistingClient] = useState(false);
  const [existingCustomerPhone, setExistingCustomerPhone] = useState("");
  const [existingCustomerCode, setExistingCustomerCode] = useState("");
  const [validatedExistingCustomer, setValidatedExistingCustomer] = useState(null);
  const [googleRegistrationCredential, setGoogleRegistrationCredential] = useState("");
  const [googleRegistrationProfile, setGoogleRegistrationProfile] = useState(null);
  const [googleRegistrationMessage, setGoogleRegistrationMessage] = useState("");
  const [googleScriptReady, setGoogleScriptReady] = useState(false);
  const [googleScriptFailed, setGoogleScriptFailed] = useState(false);
  const isExistingCustomerEmailLocked = Boolean(validatedExistingCustomer?.emailLocked);
  const googleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;

  const completeCustomerLogin = (data) => {
    const profile = data.user || data.profile?.user || null;
    const phone = profile?.phone || data.account?.phone || "";
    setCustomerProfile(profile);
    setCustomerContactRequired(!isValidNepalMobileNumber(phone));
    setToken(storeAuthTokens(data));
  };

  const promptExistingAccountLogin = () => {
    setCurrentState("Login");
    setPassword("");
    toast.info("An account already exists for this email. Please log in instead.");
  };

  const openGoogleRegistrationForm = ({
    googleCredential = "",
    googleProfile = {},
    message = "",
    termsAccepted = false,
  } = {}) => {
    if (googleCredential) setGoogleRegistrationCredential(googleCredential);
    setGoogleRegistrationProfile(googleProfile);
    setFirstName(googleProfile.firstName || "");
    setLastName(googleProfile.lastName || "");
    setEmail(googleProfile.email || "");
    setPhone(String(googleProfile.phone || "").replace(/\D/g, ""));
    const importedGender = String(googleProfile.gender || "").toUpperCase();
    setGender(["FEMALE", "MALE", "OTHER"].includes(importedGender)
      ? importedGender
      : "PREFER_NOT_TO_SAY");
    setGoogleRegistrationMessage(getGoogleRegistrationNotice(message));
    setCurrentState("Sign Up");
    setShowExistingClient(false);
    if (termsAccepted) setAgreeTerms(true);
  };

  const getCurrentGoogleTermsVersion = async () => {
    if (storefrontContent?.termsVersion) return storefrontContent.termsVersion;
    const response = await axios.get(`${backendUrl}/api/storefront-content`);
    const content = response.data?.content;
    if (!response.data?.success || !content?.termsVersion) {
      throw new Error(response.data?.message || "Current Terms & Conditions are unavailable.");
    }
    setStorefrontContent(content);
    return content.termsVersion;
  };

  const handleGoogleAuthorizationCode = async (code) => {
    let credential = "";
    let googleProfile = {};
    try {
      setLoading(true);
      setGoogleLoginLoading(true);
      const exchangeResponse = await axios.post(
        `${backendUrl}/api/auth/google/customer`,
        { code },
        { headers: { "X-Requested-With": "XmlHttpRequest" } },
      );
      if (exchangeResponse.data?.success && !exchangeResponse.data?.requiresRegistration) {
        completeCustomerLogin(exchangeResponse.data);
        toast.success("Logged in with Google!");
        return;
      }

      if (!exchangeResponse.data?.requiresRegistration || !exchangeResponse.data?.googleCredential) {
        throw new Error(exchangeResponse.data?.message || "Unable to verify your Google account.");
      }

      credential = exchangeResponse.data.googleCredential;
      googleProfile = exchangeResponse.data.googleProfile || {};
      const phoneNumber = String(googleProfile.phone || "");
      openGoogleRegistrationForm({
        googleCredential: credential,
        googleProfile,
        message: exchangeResponse.data.message || "",
        termsAccepted: true,
      });

      if (!isValidNepalMobileNumber(phoneNumber)) {
        const message = exchangeResponse.data.message || (phoneNumber
          ? "Google did not provide a valid Nepal mobile number. Enter a valid number to continue."
          : "Google did not provide a phone number. Enter your number to continue.");
        openGoogleRegistrationForm({
          googleCredential: credential,
          googleProfile,
          message,
          termsAccepted: true,
        });
        return;
      }

      let termsVersion;
      try {
        termsVersion = await getCurrentGoogleTermsVersion();
      } catch (error) {
        const message = error.response?.data?.message
          || error.message
          || "Current Terms & Conditions are unavailable.";
        openGoogleRegistrationForm({
          googleCredential: credential,
          googleProfile,
          message,
          termsAccepted: true,
        });
        if (error.response?.data?.code === "TERMS_VERSION_CHANGED") {
          await refreshTermsForAcceptance();
          return;
        }
        toast.error(message);
        return;
      }

      const registrationResponse = await axios.post(`${backendUrl}/api/auth/google/customer`, {
        credential,
        firstName: sanitizeInput(googleProfile.firstName || "", { stripAllHtml: true }),
        lastName: sanitizeInput(googleProfile.lastName || "", { stripAllHtml: true }),
        phone: phoneNumber,
        gender: googleProfile.gender || "PREFER_NOT_TO_SAY",
        termsAccepted: true,
        termsVersion,
        autoRegisterIfPhoneAvailable: true,
      });
      if (registrationResponse.data?.requiresRegistration) {
        const message = registrationResponse.data.message
          || "Please review your details to complete registration.";
        openGoogleRegistrationForm({
          googleCredential: credential,
          googleProfile: registrationResponse.data.googleProfile || googleProfile,
          message,
          termsAccepted: true,
        });
        return;
      }
      if (registrationResponse.data?.success) {
        completeCustomerLogin(registrationResponse.data);
        toast.success("Account created successfully!");
        return;
      }
      throw new Error(registrationResponse.data?.message || "Unable to create your account.");
    } catch (error) {
      const responseData = error.response?.data;
      if (credential) {
        const message = responseData?.message || error.message || "Unable to create your account.";
        openGoogleRegistrationForm({
          googleCredential: credential,
          googleProfile,
          message,
          termsAccepted: true,
        });
        if (responseData?.code === "TERMS_VERSION_CHANGED") {
          await refreshTermsForAcceptance();
        } else {
          toast.error(message);
        }
      } else {
        toast.error(getGoogleProfileFailureMessage(error));
      }
    } finally {
      setLoading(false);
      setGoogleLoginLoading(false);
    }
  };

  const requestGoogleAuthorizationCode = () => {
    const initCodeClient = window.google?.accounts?.oauth2?.initCodeClient;
    if (!googleClientId || !initCodeClient) {
      toast.error("Google login is unavailable. Please try again later.");
      return;
    }

    try {
      const codeClient = initCodeClient({
        client_id: googleClientId,
        scope: GOOGLE_AUTH_SCOPES,
        ux_mode: "popup",
        callback: (response) => {
          if (response?.error || !response?.code) {
            setLoading(false);
            setGoogleLoginLoading(false);
            toast.error("Google authorization was not completed. You can try again or use email login.");
            return;
          }
          void handleGoogleAuthorizationCode(response.code);
        },
        error_callback: (error) => {
          setLoading(false);
          setGoogleLoginLoading(false);
          if (error?.type === "popup_closed") {
            toast.error(
              "We couldn't finish logging you in with Google. Please try again, or use email login.",
            );
            return;
          }
          toast.error(error?.type === "popup_failed_to_open"
            ? "The Google authorization window could not be opened. Allow popups and try again."
            : "Google authorization could not be started. Please try again.");
        },
      });
      setLoading(true);
      setGoogleLoginLoading(true);
      codeClient.requestCode();
    } catch (error) {
      setLoading(false);
      setGoogleLoginLoading(false);
      toast.error(error.message || "Unable to start Google login.");
    }
  };

  const completeGoogleRegistration = async (event) => {
    event.preventDefault();
    if (!firstName.trim() || !lastName.trim()) {
      toast.error("Please enter your first and last name.");
      return;
    }
    if (!isValidNepalMobileNumber(phone)) {
      toast.error("Please enter a valid mobile number starting with 98 or 97.");
      return;
    }
    if (!agreeTerms) {
      toast.error("Please agree to the Terms & Conditions to register.");
      return;
    }
    if (!storefrontContent?.termsVersion) {
      toast.error("Terms & Conditions are still loading. Please try again.");
      return;
    }

    try {
      setLoading(true);
      const response = await axios.post(`${backendUrl}/api/auth/google/customer`, {
        credential: googleRegistrationCredential,
        firstName: sanitizeInput(firstName, { stripAllHtml: true }),
        lastName: sanitizeInput(lastName, { stripAllHtml: true }),
        phone: phone.trim(),
        gender,
        termsAccepted: true,
        termsVersion: storefrontContent.termsVersion,
      });
      if (response.data?.success) {
        completeCustomerLogin(response.data);
        toast.success("Account created successfully!");
        return;
      }
      toast.error(response.data?.message || "Unable to create your account.");
    } catch (error) {
      if (error.response?.data?.code === "TERMS_VERSION_CHANGED") {
        await refreshTermsForAcceptance();
      }
      toast.error(error.response?.data?.message || error.message || "Unable to create your account.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!googleClientId) return undefined;

    const markGoogleScriptReady = () => {
      const ready = Boolean(window.google?.accounts?.oauth2?.initCodeClient);
      setGoogleScriptReady(ready);
      setGoogleScriptFailed(!ready);
    };

    if (window.google?.accounts?.oauth2?.initCodeClient) {
      setGoogleScriptReady(true);
      return undefined;
    }

    let script = document.querySelector('script[data-google-identity-services="true"]');
    const onScriptLoad = () => markGoogleScriptReady();
    const onScriptError = () => setGoogleScriptFailed(true);
    if (!script) {
      script = document.createElement("script");
      script.src = "https://accounts.google.com/gsi/client";
      script.async = true;
      script.defer = true;
      script.dataset.googleIdentityServices = "true";
      script.addEventListener("load", onScriptLoad);
      script.addEventListener("error", onScriptError);
      document.head.appendChild(script);
    } else {
      script.addEventListener("load", onScriptLoad);
      script.addEventListener("error", onScriptError);
    }
    return () => {
      script.removeEventListener("load", onScriptLoad);
      script.removeEventListener("error", onScriptError);
    };
  }, [googleClientId]);

  const refreshTermsForAcceptance = async () => {
    try {
      const response = await axios.get(`${backendUrl}/api/storefront-content`);
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to refresh Terms & Conditions.");
      setStorefrontContent(response.data.content);
    } catch (error) {
      console.error("Unable to refresh Terms & Conditions:", error);
      toast.error(error.response?.data?.message || error.message || "Unable to refresh Terms & Conditions.");
    }
    setAgreeTerms(false);
    setIsTermsOpen(true);
  };

  const onSubmitHandler = async (event) => {
    event.preventDefault();

    if (googleRegistrationCredential) {
      await completeGoogleRegistration(event);
      return;
    }

    if (currentState === "Sign Up" && showExistingClient) {
      if (!validatedExistingCustomer) {
        if (!existingCustomerPhone.trim() || !existingCustomerCode.trim()) {
          toast.error("Please enter your mobile number and secret code first.");
          return;
        }
        if (!isValidNepalMobileNumber(existingCustomerPhone)) {
          toast.error("Please enter a valid mobile number starting with 98 or 97.");
          return;
        }

        try {
          setLoading(true);
          const response = await axios.post(backendUrl + "/api/user/social/validate", {
            phone: existingCustomerPhone.trim(),
            code: existingCustomerCode.trim(),
          });

          if (response.data.success && response.data.customer) {
            const customer = response.data.customer;
            setValidatedExistingCustomer(customer);
            setPhone(existingCustomerPhone.trim());
            setFirstName(customer.firstName || "");
            setLastName(customer.lastName || "");
            setGender(customer.gender || "PREFER_NOT_TO_SAY");
            setEmail(customer.email || "");
            toast.success("Customer verified. Please complete the account setup.");
            return;
          }

          toast.error(response.data.message || "Unable to verify your account");
          return;
        } catch (error) {
          console.log(error);
          toast.error(error.response?.data?.message || error.message);
          return;
        } finally {
          setLoading(false);
        }
      }

      if (!email.trim() || !isValidEmail(email)) {
        toast.error("Please enter a valid email address");
        return;
      }
      if (!password || password.length < 8) {
        toast.error("Please enter a strong password with at least 8 characters");
        return;
      }
      if (!firstName.trim() || !lastName.trim()) {
        toast.error("Please confirm your first and last name");
        return;
      }
      if (!agreeTerms) {
        toast.error("Please agree to the Terms & Conditions to continue");
        return;
      }
      if (!storefrontContent?.termsVersion) {
        toast.error("Terms & Conditions are still loading. Please try again.");
        return;
      }

      try {
        setLoading(true);
        const response = await axios.post(backendUrl + "/api/user/social/activate", {
          phone: existingCustomerPhone.trim(),
          code: existingCustomerCode.trim(),
          email: sanitizeInput(email).toLowerCase(),
          password,
          firstName: sanitizeInput(firstName, { stripAllHtml: true }),
          lastName: sanitizeInput(lastName, { stripAllHtml: true }),
          gender,
          termsAccepted: true,
          termsVersion: storefrontContent?.termsVersion,
        });

        if (response.data.success) {
          completeCustomerLogin(response.data);
          toast.success("Welcome back! Your loyalty profile has been restored.");
        } else {
          toast.error(response.data.message || "Unable to activate your customer account");
        }
      } catch (error) {
        if (error.response?.data?.code === "TERMS_VERSION_CHANGED") {
          await refreshTermsForAcceptance();
        }
        console.log(error);
        toast.error(error.response?.data?.message || error.message);
      } finally {
        setLoading(false);
      }
      return;
    }

    if (!email.trim() || !isValidEmail(email)) {
      toast.error("Please enter a valid email address");
      return;
    }

    if (currentState === "Sign Up") {
      if (!firstName.trim()) {
        toast.error("Please enter your first name");
        return;
      }
      if (!lastName.trim()) {
        toast.error("Please enter your last name");
        return;
      }
      if (!showExistingClient && !isValidNepalMobileNumber(phone)) {
        toast.error("Please enter a valid mobile number starting with 98 or 97.");
        return;
      }
      if (!agreeTerms) {
        toast.error("Please agree to the Terms & Conditions to register");
        return;
      }
      if (!storefrontContent?.termsVersion) {
        toast.error("Terms & Conditions are still loading. Please try again.");
        return;
      }
    }

    try {
      setLoading(true);
      if (currentState === "Sign Up") {
        const response = await axios.post(backendUrl + "/api/user/register", {
          firstName: sanitizeInput(firstName, { stripAllHtml: true }),
          lastName: sanitizeInput(lastName, { stripAllHtml: true }),
          gender,
          email: sanitizeInput(email).toLowerCase(),
          phone: phone.trim(),
          password,
          termsAccepted: true,
          termsVersion: storefrontContent?.termsVersion,
        });
        if (response.data.success) {
          completeCustomerLogin(response.data);
          toast.success("Account created successfully!");
        } else if (response.data.code === "EMAIL_ALREADY_REGISTERED") {
          promptExistingAccountLogin();
        } else {
          toast.error(response.data.message);
        }
      } else {
        const passwordEnvelope = await encryptPassword(password, "AUTH_LOGIN", backendUrl);
        const response = await axios.post(backendUrl + "/api/auth/login", {
          email: email.trim().toLowerCase(),
          portal: "CUSTOMER",
          passwordEnvelope,
        });
        if (response.data.success) {
          completeCustomerLogin(response.data);
          toast.success("Logged in successfully!");
        } else {
          toast.error(response.data.message);
        }
      }
    } catch (error) {
      if (error.response?.data?.code === "TERMS_VERSION_CHANGED") {
        await refreshTermsForAcceptance();
      }
      if (error.response?.data?.code === "EMAIL_ALREADY_REGISTERED") {
        promptExistingAccountLogin();
        return;
      }
      console.log(error);
      toast.error(error.response?.data?.message || error.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (token) {
      navigate(redirectTo, { replace: true });
    }
  }, [token, redirectTo, navigate]);

  const passwordResetEnabled = import.meta.env.VITE_PASSWORD_RESET_ENABLED !== "false";
  const isGoogleRegistration = Boolean(googleRegistrationCredential);

  if (passwordResetEnabled && showForgotPassword) {
    return (
      <PasswordResetFlow
        backendUrl={backendUrl}
        onBack={() => setShowForgotPassword(false)}
        onComplete={() => {
          setShowForgotPassword(false);
          setPassword("");
          toast.success("Password reset successfully. Log in with your new password.");
        }}
      />
    );
  }

  return (
    <>
      <form
        onSubmit={onSubmitHandler}
        className={`login-page flex flex-col items-center w-[90%] sm:max-w-[420px] m-auto mt-14 gap-4 text-gray-800 bg-white p-6 sm:p-8 rounded-2xl border border-gray-100 shadow-sm ${
          isGoogleRegistration ? "google-registration-page" : ""
        }`}
      >
        {redirectTo === "/place-order" && (
          <div className="w-full bg-slate-50 border border-slate-200 rounded-xl p-3 text-xs text-slate-700 text-center mb-1">
            🛒 <span className="font-semibold">Checkout in progress</span>: Log in or create an account to proceed directly with your order.
          </div>
        )}

        {isGoogleRegistration ? (
          <div className="google-registration-heading w-full">
            <p className="google-registration-eyebrow">CUSTOMER ACCOUNT · PROFILE SETUP</p>
            <h1 className="prata-regular">A few details, then you&apos;re in</h1>
            <p>Review your Google details and add a contact number for your account.</p>
          </div>
        ) : (
          <div className="inline-flex items-center gap-2 mb-2 mt-2">
            <p className="prata-regular text-3xl">{currentState}</p>
            <hr className="border-none h-[1.5px] w-8 bg-gray-800" />
          </div>
        )}

        {googleRegistrationCredential && (
          <div className="google-registration-panel w-full">
            <div className="google-registration-account">
              <span className="google-registration-avatar" aria-hidden="true">
                {(googleRegistrationProfile?.firstName || email || "G").slice(0, 1).toUpperCase()}
              </span>
              <div className="min-w-0 flex-1">
                <p className="google-registration-label">GOOGLE ACCOUNT</p>
                <p className="google-registration-email">{googleRegistrationProfile?.email || email}</p>
              </div>
              <span className="google-registration-verified" aria-label="Google account verified">✓</span>
            </div>
            {googleRegistrationMessage && (
              <div role="status" className="google-registration-notice">
                <span aria-hidden="true">!</span>
                <p>{googleRegistrationMessage}</p>
              </div>
            )}
            <div className="google-registration-fields">
              <div className="google-registration-field">
                <label htmlFor="google-customer-first-name">First name</label>
                <input
                  id="google-customer-first-name"
                  onChange={(e) => setFirstName(e.target.value)}
                  value={firstName}
                  type="text"
                  autoComplete="given-name"
                  className="google-registration-input"
                  placeholder="Your first name"
                  required
                />
              </div>
              <div className="google-registration-field">
                <label htmlFor="google-customer-last-name">Last name</label>
                <input
                  id="google-customer-last-name"
                  onChange={(e) => setLastName(e.target.value)}
                  value={lastName}
                  type="text"
                  autoComplete="family-name"
                  className="google-registration-input"
                  placeholder="Your last name"
                  required
                />
              </div>
            </div>
            <div className="google-registration-field">
              <label htmlFor="google-customer-phone">Mobile number</label>
              <input
                id="google-customer-phone"
                onChange={(e) => setPhone(e.target.value.replace(/[^0-9]/g, ""))}
                value={phone}
                type="tel"
                autoComplete="tel"
                className="google-registration-input"
                placeholder="98XXXXXXXX"
                required
              />
              <p className="google-registration-hint">Used for delivery updates and account support.</p>
            </div>
            <div className="google-registration-field">
              <label htmlFor="google-customer-gender">
                Gender <span>(optional)</span>
              </label>
              <select
                id="google-customer-gender"
                value={gender}
                onChange={(e) => setGender(e.target.value)}
                className="google-registration-input"
              >
                <option value="PREFER_NOT_TO_SAY">Prefer not to say</option>
                <option value="FEMALE">Female</option>
                <option value="MALE">Male</option>
                <option value="OTHER">Other</option>
              </select>
            </div>
            <button
              type="button"
              onClick={() => {
                setGoogleRegistrationCredential("");
                setGoogleRegistrationProfile(null);
                setAgreeTerms(false);
                setGoogleRegistrationMessage("");
              }}
              className="google-registration-back"
            >
              Use a different login method
            </button>
          </div>
        )}

        {/* Login fields — always shown in Login state */}
        {currentState === "Login" && !googleRegistrationCredential && (
          <>
            <input
              onChange={(e) => setEmail(e.target.value)}
              value={email}
              type="email"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
              placeholder="Email address"
              required
            />
            <PasswordInput
              onChange={(e) => setPassword(e.target.value)}
              value={password}
              placeholder="Password"
              required
            />
          </>
        )}

        {currentState === "Sign Up" && !googleRegistrationCredential && (
          <button
            type="button"
            onClick={() => {
              setShowExistingClient((prev) => !prev);
              setValidatedExistingCustomer(null);
              setExistingCustomerPhone("");
              setExistingCustomerCode("");
            }}
            className="w-full text-left text-xs font-medium text-slate-700 hover:text-black underline underline-offset-2"
          >
            {showExistingClient ? "Create a new account instead" : "Already a client? Continue with your code"}
          </button>
        )}

        {currentState === "Sign Up" && !googleRegistrationCredential && showExistingClient && (
          <div className="w-full space-y-3 rounded-xl border border-emerald-200 bg-emerald-50 p-3">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-emerald-700">
              Existing customer verification
            </div>

            {!validatedExistingCustomer ? (
              <>
                <input
                  onChange={(e) => setExistingCustomerPhone(e.target.value.replace(/[^0-9]/g, ""))}
                  value={existingCustomerPhone}
                  type="tel"
                  className="w-full px-3 py-2 border border-emerald-200 rounded-lg text-sm focus:outline-none focus:border-emerald-600 bg-white"
                  placeholder="Contact number"
                  required
                />
                <input
                  onChange={(e) => setExistingCustomerCode(e.target.value.toUpperCase())}
                  value={existingCustomerCode}
                  type="text"
                  className="w-full px-3 py-2 border border-emerald-200 rounded-lg text-sm focus:outline-none focus:border-emerald-600 bg-white uppercase"
                  placeholder="Code"
                  required
                />
              </>
            ) : (
              <div className="rounded-lg border border-emerald-200 bg-white px-3 py-2 text-[11px] text-emerald-700">
                Verified customer: <span className="font-semibold">{validatedExistingCustomer.firstName || ""} {validatedExistingCustomer.lastName || ""}</span>
              </div>
            )}
          </div>
        )}

        {currentState === "Sign Up" && !googleRegistrationCredential && showExistingClient && validatedExistingCustomer && (
          <>
            <div className="w-full flex gap-3">
              <input
                onChange={(e) => setFirstName(e.target.value)}
                value={firstName}
                type="text"
                className="w-1/2 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
                placeholder="First Name"
                required
              />
              <input
                onChange={(e) => setLastName(e.target.value)}
                value={lastName}
                type="text"
                className="w-1/2 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
                placeholder="Last Name"
                required
              />
            </div>

            <div className="w-full">
              <label className="block text-xs font-medium text-gray-600 mb-1.5">Gender</label>
              <select
                value={gender}
                onChange={(e) => setGender(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black bg-white"
              >
                <option value="MALE">Male</option>
                <option value="FEMALE">Female</option>
                <option value="OTHER">Other</option>
                <option value="PREFER_NOT_TO_SAY">Prefer not to say</option>
              </select>
            </div>
          </>
        )}

        {currentState === "Sign Up" && !googleRegistrationCredential && !(showExistingClient && !validatedExistingCustomer) && (
          <>
            {/* First Name + Last Name */}
            {!showExistingClient && (
              <div className="w-full flex gap-3">
                <input
                  onChange={(e) => setFirstName(e.target.value)}
                  value={firstName}
                  type="text"
                  className="w-1/2 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
                  placeholder="First Name"
                  required
                />
                <input
                  onChange={(e) => setLastName(e.target.value)}
                  value={lastName}
                  type="text"
                  className="w-1/2 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
                  placeholder="Last Name"
                  required
                />
              </div>
            )}

            {/* Gender */}
            {!showExistingClient && (
              <div className="w-full">
                <label className="block text-xs font-medium text-gray-600 mb-1.5">Gender</label>
                <select
                  value={gender}
                  onChange={(e) => setGender(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black bg-white"
                >
                  <option value="MALE">Male</option>
                  <option value="FEMALE">Female</option>
                  <option value="OTHER">Other</option>
                  <option value="PREFER_NOT_TO_SAY">Prefer not to say</option>
                </select>
              </div>
            )}

            {!showExistingClient && (
              <input
                onChange={(e) => setEmail(e.target.value)}
                value={email}
                type="email"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
                placeholder="Email address"
                required
              />
            )}

            {/* Phone Number Input for Sign Up */}
            {currentState === "Sign Up" && !showExistingClient && (
              <input
                onChange={(e) => setPhone(e.target.value.replace(/[^0-9]/g, ""))}
                value={phone}
                type="tel"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
                placeholder="Phone number (e.g. 9800000000)"
                required
              />
            )}

            {!showExistingClient && (
              <PasswordInput
                onChange={(e) => setPassword(e.target.value)}
                value={password}
                placeholder="Password (min 8 characters)"
                required
              />
            )}
          </>
        )}

        {currentState === "Sign Up" && !googleRegistrationCredential && showExistingClient && validatedExistingCustomer && (
          <div className="w-full">
            <label className="block text-xs font-medium text-gray-600 mb-1.5">Email</label>
            <input
              onChange={(e) => setEmail(e.target.value)}
              value={email}
              type="email"
              readOnly={isExistingCustomerEmailLocked}
              className={`w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black ${
                isExistingCustomerEmailLocked ? "bg-gray-100 text-gray-500" : "bg-white"
              }`}
              placeholder="Email address"
              required
            />
            <p className="mt-1 text-xs text-gray-500">
              {isExistingCustomerEmailLocked
                ? "This email was provided with your original order and cannot be changed."
                : "No email was saved with your original order. Enter or confirm the email you want to use to log in."}
            </p>
          </div>
        )}

        {currentState === "Sign Up" && showExistingClient && validatedExistingCustomer && (
          <div className="w-full">
            <label className="block text-xs font-medium text-gray-600 mb-1.5">Password</label>
            <PasswordInput
              onChange={(e) => setPassword(e.target.value)}
              value={password}
              placeholder="Password (min 8 characters)"
              required
            />
          </div>
        )}

        {/* Terms and Conditions Checkbox for Sign Up */}
        {currentState === "Sign Up" && (!showExistingClient || validatedExistingCustomer || googleRegistrationCredential) && (
          <div className={`w-full flex items-start gap-2 text-xs text-gray-600 mt-1 ${
            isGoogleRegistration ? "google-registration-terms" : ""
          }`}>
            <input
              type="checkbox"
              id="agreeTerms"
              checked={agreeTerms}
              onChange={(e) => setAgreeTerms(e.target.checked)}
              className="mt-0.5 w-4 h-4 text-black border-gray-300 rounded focus:ring-black cursor-pointer"
            />
            <label htmlFor="agreeTerms" className="cursor-pointer select-none leading-relaxed">
              I have read and agree to the{" "}
              <button
                type="button"
                onClick={() => setIsTermsOpen(true)}
                className="text-black font-semibold underline hover:text-gray-700"
              >
                Terms & Conditions
              </button>
              {" "}and have read the{" "}
              <Link to="/privacy-policy" className="text-black font-semibold underline hover:text-gray-700">
                Privacy Policy
              </Link>
            </label>
          </div>
        )}

        {/* Switch Between Login and Sign Up */}
        {!googleRegistrationCredential && (
        <div className="w-full flex justify-between text-sm mt-1">
          {currentState === "Login" && passwordResetEnabled ? (
            <button
              type="button"
              onClick={() => setShowForgotPassword(true)}
              className="cursor-pointer text-xs text-gray-500 hover:text-black"
            >
              Forgot your password?
            </button>
          ) : (
            <div></div>
          )}

          {currentState === "Login" ? (
            <p
              onClick={() => setCurrentState("Sign Up")}
              className="cursor-pointer text-xs font-semibold text-black hover:underline"
            >
              Create account
            </p>
          ) : (
            <p
              onClick={() => setCurrentState("Login")}
              className="cursor-pointer text-xs font-semibold text-black hover:underline ml-auto"
            >
              Already have an account? Login
            </p>
          )}
        </div>
        )}

        {/* Submit Button */}
        <button
          disabled={loading}
          className={`bg-black text-white font-medium px-8 py-2.5 mt-2 rounded-lg w-full hover:bg-gray-800 active:scale-95 transition-all disabled:opacity-50 flex items-center justify-center gap-2 ${
            isGoogleRegistration ? "google-registration-submit" : ""
          }`}
        >
          {loading && (
            <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
          )}
          {googleRegistrationCredential
            ? "Complete Google Sign Up"
            : currentState === "Login"
            ? "Login"
            : showExistingClient && !validatedExistingCustomer
              ? "Verify Customer"
              : showExistingClient
                ? "Finish Account Setup"
                : "Create Account"}
        </button>

        {googleClientId && !googleRegistrationCredential && !showExistingClient && (
          <div className="w-full flex flex-col items-center gap-3">
            <div className="flex w-full items-center gap-3 text-xs text-gray-400">
              <hr className="flex-1 border-gray-200" />
              <span>or log in with Google</span>
              <hr className="flex-1 border-gray-200" />
            </div>
            <button
              type="button"
              onClick={requestGoogleAuthorizationCode}
              disabled={loading || !googleScriptReady}
              className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5 text-sm font-semibold text-gray-800 hover:bg-gray-50 disabled:cursor-wait disabled:opacity-60"
            >
              {googleLoginLoading
                ? "Connecting to Google..."
                : googleScriptFailed
                  ? "Google login unavailable"
                  : googleScriptReady
                    ? "Continue with Google"
                    : "Loading Google login..."}
            </button>
            <p className="text-center text-[11px] leading-relaxed text-gray-500">
              By continuing, you agree to the current{" "}
              <Link to="/terms-and-conditions" className="font-semibold underline underline-offset-2">
                Terms & Conditions
              </Link>
              {" "}and acknowledge the{" "}
              <Link to="/privacy-policy" className="font-semibold underline underline-offset-2">
                Privacy Policy
              </Link>
              . Google login and available profile details are requested together.
            </p>
          </div>
        )}
      </form>

      {/* Terms and Conditions Modal */}
      <TermsAndConditionsModal
        isOpen={isTermsOpen}
        onClose={() => setIsTermsOpen(false)}
        onAccept={() => setAgreeTerms(true)}
      />
    </>
  );
};

export default Login;
