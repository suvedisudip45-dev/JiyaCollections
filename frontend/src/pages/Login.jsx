import { useContext, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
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
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [showExistingClient, setShowExistingClient] = useState(false);
  const [existingCustomerPhone, setExistingCustomerPhone] = useState("");
  const [existingCustomerCode, setExistingCustomerCode] = useState("");
  const [validatedExistingCustomer, setValidatedExistingCustomer] = useState(null);
  const [googleRegistrationCredential, setGoogleRegistrationCredential] = useState("");
  const [googleRegistrationProfile, setGoogleRegistrationProfile] = useState(null);
  const googleButtonRef = useRef(null);
  const googleCredentialHandlerRef = useRef(null);
  const googleInitializedRef = useRef(false);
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

  const handleGoogleCredential = async (credential) => {
    if (!credential) {
      toast.error("Google sign-in did not return a credential. Please try again.");
      return;
    }

    try {
      setLoading(true);
      const response = await axios.post(`${backendUrl}/api/auth/google/customer`, { credential });
      if (response.data?.requiresRegistration) {
        setGoogleRegistrationCredential(credential);
        setGoogleRegistrationProfile(response.data.googleProfile || null);
        setFirstName(response.data.googleProfile?.firstName || "");
        setLastName(response.data.googleProfile?.lastName || "");
        setEmail(response.data.googleProfile?.email || "");
        setPhone("");
        setGender("PREFER_NOT_TO_SAY");
        setCurrentState("Sign Up");
        setShowExistingClient(false);
        setAgreeTerms(false);
        return;
      }
      if (response.data?.success) {
        completeCustomerLogin(response.data);
        toast.success("Signed in with Google!");
        return;
      }
      toast.error(response.data?.message || "Unable to sign in with Google.");
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to sign in with Google.");
    } finally {
      setLoading(false);
    }
  };
  googleCredentialHandlerRef.current = handleGoogleCredential;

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

    const renderGoogleButton = () => {
      if (!googleButtonRef.current || !window.google?.accounts?.id) return;
      if (!googleInitializedRef.current) {
        window.google.accounts.id.initialize({
          client_id: googleClientId,
          callback: (response) => googleCredentialHandlerRef.current?.(response.credential),
        });
        googleInitializedRef.current = true;
      }
      window.google.accounts.id.renderButton(googleButtonRef.current, {
        theme: "outline",
        size: "large",
        shape: "rectangular",
        text: "continue_with",
        width: Math.max(120, Math.min(360, googleButtonRef.current.clientWidth)),
      });
    };

    if (window.google?.accounts?.id) {
      renderGoogleButton();
      return undefined;
    }

    let script = document.querySelector('script[data-google-identity-services="true"]');
    const onScriptLoad = () => renderGoogleButton();
    if (!script) {
      script = document.createElement("script");
      script.src = "https://accounts.google.com/gsi/client";
      script.async = true;
      script.defer = true;
      script.dataset.googleIdentityServices = "true";
      script.addEventListener("load", onScriptLoad);
      document.head.appendChild(script);
    } else {
      script.addEventListener("load", onScriptLoad);
    }
    return () => script.removeEventListener("load", onScriptLoad);
  }, [googleClientId, googleRegistrationCredential, showExistingClient]);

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

  if (passwordResetEnabled && showForgotPassword) {
    return (
      <PasswordResetFlow
        backendUrl={backendUrl}
        onBack={() => setShowForgotPassword(false)}
        onComplete={() => {
          setShowForgotPassword(false);
          setPassword("");
          toast.success("Password reset successfully. Sign in with your new password.");
        }}
      />
    );
  }

  return (
    <>
      <form
        onSubmit={onSubmitHandler}
        className="login-page flex flex-col items-center w-[90%] sm:max-w-[420px] m-auto mt-14 gap-4 text-gray-800 bg-white p-6 sm:p-8 rounded-2xl border border-gray-100 shadow-sm"
      >
        {redirectTo === "/place-order" && (
          <div className="w-full bg-slate-50 border border-slate-200 rounded-xl p-3 text-xs text-slate-700 text-center mb-1">
            🛒 <span className="font-semibold">Checkout in progress</span>: Log in or create an account to proceed directly with your order.
          </div>
        )}

        <div className="inline-flex items-center gap-2 mb-2 mt-2">
          <p className="prata-regular text-3xl">{currentState}</p>
          <hr className="border-none h-[1.5px] w-8 bg-gray-800" />
        </div>

        {googleClientId && !googleRegistrationCredential && !showExistingClient && (
          <div className="w-full flex flex-col items-center gap-3">
            <div ref={googleButtonRef} className="min-h-10 w-full flex justify-center" />
            <div className="flex w-full items-center gap-3 text-xs text-gray-400">
              <hr className="flex-1 border-gray-200" />
              <span>or use email</span>
              <hr className="flex-1 border-gray-200" />
            </div>
          </div>
        )}

        {googleRegistrationCredential && (
          <div className="w-full space-y-3 rounded-xl border border-gray-200 bg-gray-50 p-3">
            <p className="text-sm font-semibold text-gray-800">Finish creating your customer account</p>
            <p className="text-xs text-gray-500">Google account: {googleRegistrationProfile?.email || email}</p>
            <div className="flex gap-3">
              <input
                onChange={(e) => setFirstName(e.target.value)}
                value={firstName}
                type="text"
                autoComplete="given-name"
                className="w-1/2 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
                placeholder="First name"
                required
              />
              <input
                onChange={(e) => setLastName(e.target.value)}
                value={lastName}
                type="text"
                autoComplete="family-name"
                className="w-1/2 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
                placeholder="Last name"
                required
              />
            </div>
            <input
              onChange={(e) => setPhone(e.target.value.replace(/[^0-9]/g, ""))}
              value={phone}
              type="tel"
              autoComplete="tel"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
              placeholder="Phone number (e.g. 9800000000)"
              required
            />
            <div>
              <label className="mb-1.5 block text-xs font-medium text-gray-600" htmlFor="google-customer-gender">
                Gender
              </label>
              <select
                id="google-customer-gender"
                value={gender}
                onChange={(e) => setGender(e.target.value)}
                className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:border-black focus:outline-none"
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
              }}
              className="text-xs font-medium text-gray-600 underline underline-offset-2"
            >
              Use a different sign-in method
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
            <input
              onChange={(e) => setPassword(e.target.value)}
              value={password}
              type="password"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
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
              <input
                onChange={(e) => setPassword(e.target.value)}
                value={password}
                type="password"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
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
                : "No email was saved with your original order. Enter or confirm the email you want to use for account sign-in."}
            </p>
          </div>
        )}

        {currentState === "Sign Up" && showExistingClient && validatedExistingCustomer && (
          <div className="w-full">
            <label className="block text-xs font-medium text-gray-600 mb-1.5">Password</label>
            <input
              onChange={(e) => setPassword(e.target.value)}
              value={password}
              type="password"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:border-black"
              placeholder="Password (min 8 characters)"
              required
            />
          </div>
        )}

        {/* Terms and Conditions Checkbox for Sign Up */}
        {currentState === "Sign Up" && (!showExistingClient || validatedExistingCustomer || googleRegistrationCredential) && (
          <div className="w-full flex items-start gap-2 text-xs text-gray-600 mt-1">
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
          className="bg-black text-white font-medium px-8 py-2.5 mt-2 rounded-lg w-full hover:bg-gray-800 active:scale-95 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
        >
          {loading && (
            <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
          )}
          {googleRegistrationCredential
            ? "Complete Google Sign Up"
            : currentState === "Login"
            ? "Sign In"
            : showExistingClient && !validatedExistingCustomer
              ? "Verify Customer"
              : showExistingClient
                ? "Finish Account Setup"
                : "Create Account"}
        </button>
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
