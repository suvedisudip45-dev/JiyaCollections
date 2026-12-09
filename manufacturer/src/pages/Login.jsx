import React, { useEffect, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { ArrowLeft, Factory, Lock, Mail, ArrowRight, Shield, ShieldCheck, UserPlus, MapPin, Building, Phone, Calendar, Clock, RotateCcw, MailCheck, RefreshCw, Smartphone } from "lucide-react";
import { useManufacturer } from "../context/ManufacturerContext";
import { getDistrictsForProvince, useLocationLookups } from "../utils/locationLookups";
import { storeAuthTokens } from "../auth/tokenStorage";
import PasswordResetFlow from "../components/PasswordResetFlow";
import OtpInput from "../components/OtpInput";
import { encryptPassword, getPasswordPolicyError } from "../utils/passwordEncryption";

const isValidNepalMobileNumber = (value = "") => {
  const digits = String(value || "").replace(/\D/g, "");
  const normalized = digits.replace(/^0+/, "").replace(/^977/, "");
  return /^9[78]\d{8}$/.test(normalized);
};

const defaultRegisterForm = {
  businessName: "",
  taxIdType: "PAN",
  taxIdNumber: "",
  email: "",
  password: "",
  phone: "",
  province: "Bagmati Province",
  district: "Kathmandu",
  city: "",
  street: "",
  landmark: "",
  address: "",
  pickupAddress: "",
  pickupContactName: "",
  pickupContactPhone: "",
  pickupWindow: "",
  returnInstructions: "",
  contractStartDate: new Date().toISOString().split("T")[0],
  contractExpiryDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split("T")[0],
};

const defaultDistributorForm = {
  name: "",
  email: "",
  password: "",
  phone: "",
  province: "Bagmati Province",
  district: "Kathmandu",
  city: "",
  street: "",
  landmark: "",
  address: "",
  pickupAddress: "",
  pickupContactName: "",
  pickupContactPhone: "",
  pickupWindow: "",
  returnInstructions: "",
  contractStartDate: new Date().toISOString().split("T")[0],
  contractExpiryDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split("T")[0],
};

const formatCountdown = (seconds) => `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

const Login = () => {
  const { setToken, backendUrl, storefrontBranding } = useManufacturer();
  const { lookups: locationLookups, lookupError } = useLocationLookups(backendUrl);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [loginStep, setLoginStep] = useState("credentials");
  const [challenge, setChallenge] = useState(null);
  const [method, setMethod] = useState("");
  const [otp, setOtp] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [resendAvailableAt, setResendAvailableAt] = useState("");
  const [clock, setClock] = useState(0);
  const [showRegister, setShowRegister] = useState(false);
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [registrationType, setRegistrationType] = useState("MANUFACTURER");
  const [loginPortal, setLoginPortal] = useState("MANUFACTURER");
  const [distributorForm, setDistributorForm] = useState(defaultDistributorForm);
  const [registerForm, setRegisterForm] = useState(defaultRegisterForm);
  const [registerLoading, setRegisterLoading] = useState(false);
  const [ncmBranches, setNcmBranches] = useState([]);
  const [coveredAreas, setCoveredAreas] = useState([]);
  const [loadingNcmBranches, setLoadingNcmBranches] = useState(false);
  const [distributorNcmBranches, setDistributorNcmBranches] = useState([]);
  const [distributorCoveredAreas, setDistributorCoveredAreas] = useState([]);
  const [loadingDistributorBranches, setLoadingDistributorBranches] = useState(false);

  useEffect(() => {
    const updateClock = () => setClock(Date.now());
    updateClock();
    const timer = window.setInterval(updateClock, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const secondsUntil = (timestamp) => Math.max(0, Math.ceil((Date.parse(timestamp || "") - clock) / 1000) || 0);
  const expiresIn = secondsUntil(expiresAt);
  const resendIn = secondsUntil(resendAvailableAt);

  // Cascading NCM branches based on province and district
  useEffect(() => {
    const fetchDistrictBranches = async () => {
      if (!registerForm.province || !registerForm.district) {
        setNcmBranches([]);
        setCoveredAreas([]);
        return;
      }
      setLoadingNcmBranches(true);
      try {
        const response = await axios.get(`${backendUrl}/api/manufacturer/branches`, {
          params: { province: registerForm.province, district: registerForm.district },
        });
        const branches = response.data.success ? response.data.branches || [] : [];
        setNcmBranches(branches);
        if (branches.length > 0 && !branches.includes(registerForm.city)) {
          setRegisterForm((prev) => ({ ...prev, city: branches[0] }));
        } else if (branches.length === 0) {
          setRegisterForm((prev) => ({ ...prev, city: "", street: "" }));
        }
      } catch (error) {
        setNcmBranches([]);
        console.error("Failed to load NCM branches", error);
      } finally {
        setLoadingNcmBranches(false);
      }
    };

    fetchDistrictBranches();
  }, [backendUrl, registerForm.province, registerForm.district]);

  // Fetch covered areas when NCM town/branch changes
  useEffect(() => {
    const fetchCoveredAreas = async () => {
      if (!registerForm.city) {
        setCoveredAreas([]);
        return;
      }
      try {
        const response = await axios.get(`${backendUrl}/api/manufacturer/branches`, {
          params: {
            branch: registerForm.city,
            district: registerForm.district,
            province: registerForm.province,
          },
        });
        const areas = response.data.success ? response.data.coveredAreas || [] : [];
        setCoveredAreas(areas);
        if (areas.length > 0 && !areas.includes(registerForm.street)) {
          setRegisterForm((prev) => ({ ...prev, street: areas[0] }));
        } else if (areas.length === 0) {
          setRegisterForm((prev) => ({ ...prev, street: "" }));
        }
      } catch (error) {
        setCoveredAreas([]);
      }
    };

    fetchCoveredAreas();
  }, [backendUrl, registerForm.city, registerForm.district, registerForm.province]);

  useEffect(() => {
    const fetchDistributorBranches = async () => {
      if (!distributorForm.province || !distributorForm.district) {
        setDistributorNcmBranches([]);
        setDistributorCoveredAreas([]);
        return;
      }
      setLoadingDistributorBranches(true);
      try {
        const response = await axios.get(`${backendUrl}/api/manufacturer/branches`, {
          params: { province: distributorForm.province, district: distributorForm.district },
        });
        const branches = response.data.success ? response.data.branches || [] : [];
        setDistributorNcmBranches(branches);
        if (branches.length > 0 && !branches.includes(distributorForm.city)) {
          setDistributorForm((prev) => ({ ...prev, city: branches[0], street: "" }));
        } else if (branches.length === 0) {
          setDistributorForm((prev) => ({ ...prev, city: "", street: "" }));
        }
      } catch (error) {
        setDistributorNcmBranches([]);
        console.error("Failed to load distributor NCM branches", error);
      } finally {
        setLoadingDistributorBranches(false);
      }
    };

    fetchDistributorBranches();
  }, [backendUrl, distributorForm.province, distributorForm.district]);

  useEffect(() => {
    const fetchDistributorCoveredAreas = async () => {
      if (!distributorForm.city) {
        setDistributorCoveredAreas([]);
        return;
      }
      try {
        const response = await axios.get(`${backendUrl}/api/manufacturer/branches`, {
          params: {
            branch: distributorForm.city,
            district: distributorForm.district,
            province: distributorForm.province,
          },
        });
        const areas = response.data.success ? response.data.coveredAreas || [] : [];
        setDistributorCoveredAreas(areas);
        if (areas.length > 0 && !areas.includes(distributorForm.street)) {
          setDistributorForm((prev) => ({ ...prev, street: areas[0] }));
        } else if (areas.length === 0) {
          setDistributorForm((prev) => ({ ...prev, street: "" }));
        }
      } catch (error) {
        setDistributorCoveredAreas([]);
      }
    };

    fetchDistributorCoveredAreas();
  }, [backendUrl, distributorForm.city, distributorForm.district, distributorForm.province]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (loginStep === "credentials" && (!email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))) {
      toast.error("Please enter a valid email address");
      return;
    }
    if (loginStep === "credentials" && !password) {
      toast.error("Please enter your password");
      return;
    }

    setLoading(true);
    try {
      if (loginStep === "credentials") {
        const passwordEnvelope = await encryptPassword(password, "AUTH_LOGIN", backendUrl);
        const response = await axios.post(`${backendUrl}/api/auth/login`, {
          email: email.trim().toLowerCase(),
          targetPortal: loginPortal,
          passwordEnvelope,
        }, { withCredentials: true });
        if (response.data.requiresTwoFactor) {
          setChallenge(response.data);
          setMethod(response.data.availableMethods?.[0] || "");
          setLoginStep("method");
        } else if (response.data.success && (response.data.accessToken || response.data.token)) {
          const accessToken = storeAuthTokens(response.data);
          setToken(accessToken);
          toast.success(`Welcome back, ${loginPortal === "DRIVER" ? "driver" : loginPortal === "DISTRIBUTOR" ? "distributor" : "manufacturer"}!`);
        } else {
          toast.error(response.data.message || "Invalid credentials");
        }
      } else if (loginStep === "method") {
        const response = await axios.post(`${backendUrl}/api/auth/2fa/send`, {
          challengeId: challenge.challengeId,
          method,
        }, { withCredentials: true });
        setExpiresAt(response.data.expiresAt);
        setResendAvailableAt(response.data.resendAvailableAt);
        setOtp("");
        setLoginStep("otp");
      } else {
        const response = await axios.post(`${backendUrl}/api/auth/2fa/verify`, {
          challengeId: challenge.challengeId,
          otp,
        }, { withCredentials: true });
        if (response.data.success && (response.data.accessToken || response.data.token)) {
          const accessToken = storeAuthTokens(response.data);
          setToken(accessToken);
          setOtp("");
          toast.success(`Welcome back, ${loginPortal === "DRIVER" ? "driver" : loginPortal === "DISTRIBUTOR" ? "distributor" : "manufacturer"}!`);
        } else {
          toast.error(response.data.message || "Invalid or expired verification code.");
        }
      }
    } catch (err) {
      toast.error(err.response?.data?.message || (loginStep === "credentials" ? "Login failed. Check connection." : "Verification could not be completed."));
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    setLoading(true);
    try {
      const response = await axios.post(`${backendUrl}/api/auth/2fa/resend`, {
        challengeId: challenge.challengeId,
      }, { withCredentials: true });
      setExpiresAt(response.data.expiresAt);
      setResendAvailableAt(response.data.resendAvailableAt);
      setOtp("");
      toast.info(response.data.message || "Verification code queued for delivery.");
    } catch (err) {
      toast.error(err.response?.data?.message || "A new code could not be sent.");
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
    setLoginStep("credentials");
  };

  const handleRegisterSubmit = async (e) => {
    e.preventDefault();
    if (!registerForm.businessName.trim()) {
      toast.error("Please enter a business name");
      return;
    }
    if (!["PAN", "VAT"].includes(registerForm.taxIdType) || !/^\d{9}$/.test(registerForm.taxIdNumber)) {
      toast.error("Enter a PAN or VAT registration number containing exactly 9 digits.");
      return;
    }
    if (!registerForm.email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(registerForm.email.trim())) {
      toast.error("Please enter a valid email address");
      return;
    }
    const manufacturerPasswordError = getPasswordPolicyError(registerForm.password);
    if (manufacturerPasswordError) {
      toast.error(manufacturerPasswordError);
      return;
    }
    if (!registerForm.province || !registerForm.district || !registerForm.city) {
      toast.error("Please select province, district, and NCM town branch");
      return;
    }
    if (!isValidNepalMobileNumber(registerForm.phone)) {
      toast.error("Please enter a valid mobile number starting with 98 or 97.");
      return;
    }
    if (registerForm.pickupContactPhone && !isValidNepalMobileNumber(registerForm.pickupContactPhone)) {
      toast.error("Please enter a valid pickup contact mobile number starting with 98 or 97.");
      return;
    }

    setRegisterLoading(true);
    try {
      const formattedAddress = registerForm.address
        ? registerForm.address
        : [registerForm.street, registerForm.landmark, registerForm.city, registerForm.district, registerForm.province]
            .filter(Boolean)
            .join(", ");

      const formattedPickupAddress = registerForm.pickupAddress
        ? registerForm.pickupAddress
        : [registerForm.street, registerForm.landmark, registerForm.city].filter(Boolean).join(", ");

      const payload = {
        ...registerForm,
        passwordEnvelope: await encryptPassword(registerForm.password, "MANUFACTURER_SIGNUP", backendUrl),
        password: undefined,
        name: registerForm.businessName,
        phone: registerForm.phone.replace(/[^0-9]/g, "").replace(/^0+/, "").replace(/^977/, ""),
        pickupContactPhone: registerForm.pickupContactPhone ? registerForm.pickupContactPhone.replace(/[^0-9]/g, "").replace(/^0+/, "").replace(/^977/, "") : "",
        city: registerForm.city,
        ncmPickupBranch: registerForm.city,
        address: formattedAddress,
        pickupAddress: formattedPickupAddress,
      };

      const response = await axios.post(`${backendUrl}/api/manufacturer/register`, payload);
      if (response.data.success) {
        toast.success(response.data.message || "Registration submitted successfully");
        setShowRegister(false);
        setRegisterForm(defaultRegisterForm);
      } else {
        toast.error(response.data.message || "Registration failed");
      }
    } catch (err) {
      toast.error(err.response?.data?.message || "Unable to submit manufacturer registration");
    } finally {
      setRegisterLoading(false);
    }
  };

  const handleDistributorRegister = async (e) => {
    e.preventDefault();
    if (
      !distributorForm.name.trim() ||
      !distributorForm.province ||
      !distributorForm.district ||
      !distributorForm.city ||
      !distributorForm.street ||
      !distributorForm.landmark.trim()
    ) {
      toast.error("Please complete the business location, NCM branch, covered area, and landmark.");
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(distributorForm.email.trim())) {
      toast.error("Please enter a valid email address.");
      return;
    }
    const distributorPasswordError = getPasswordPolicyError(distributorForm.password);
    if (distributorPasswordError) {
      toast.error(distributorPasswordError);
      return;
    }
    if (!isValidNepalMobileNumber(distributorForm.phone)) {
      toast.error("Please enter a valid mobile number starting with 98 or 97.");
      return;
    }

    setRegisterLoading(true);
    try {
      const response = await axios.post(`${backendUrl}/api/distributor/register`, {
        ...distributorForm,
        passwordEnvelope: await encryptPassword(distributorForm.password, "DISTRIBUTOR_SIGNUP", backendUrl),
        password: undefined,
        name: distributorForm.name.trim(),
        email: distributorForm.email.trim().toLowerCase(),
        phone: distributorForm.phone.replace(/[^0-9]/g, "").replace(/^0+/, "").replace(/^977/, ""),
        pickupContactPhone: distributorForm.pickupContactPhone.replace(/[^0-9]/g, "").replace(/^0+/, "").replace(/^977/, ""),
        ncmPickupBranch: distributorForm.city,
        address: distributorForm.address || [
          distributorForm.street,
          distributorForm.landmark,
          distributorForm.city,
          distributorForm.district,
          distributorForm.province,
        ].filter(Boolean).join(", "),
        pickupAddress: distributorForm.pickupAddress || [
          distributorForm.street,
          distributorForm.landmark,
          distributorForm.city,
        ].filter(Boolean).join(", "),
      });
      toast.success(response.data.message || "Distributor application submitted.");
      setShowRegister(false);
      setDistributorForm(defaultDistributorForm);
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to submit distributor application.");
    } finally {
      setRegisterLoading(false);
    }
  };

  if (showForgotPassword && !showRegister) {
    return (
      <PasswordResetFlow
        backendUrl={backendUrl}
        portal={loginPortal}
        onBack={() => setShowForgotPassword(false)}
        onComplete={() => {
          setShowForgotPassword(false);
          setPassword("");
          toast.success("Password reset successfully. Sign in with your new password.");
        }}
      />
    );
  }

  if (showRegister && registrationType === "DISTRIBUTOR") {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center p-4 sm:p-6 text-slate-100">
        <div className="w-full max-w-4xl rounded-3xl border border-slate-800 bg-slate-900/90 p-6 shadow-2xl sm:p-10">
          <div className="mb-8 flex items-start justify-between gap-4 border-b border-slate-800 pb-6">
            <div>
              <h2 className="text-2xl font-black text-white">Register as Distributor</h2>
              <p className="mt-1 text-sm text-slate-400">Complete the same business, Nepal location, NCM and pickup details used for manufacturer registration. Admin approval is required before portal access.</p>
            </div>
            <button type="button" onClick={() => setShowRegister(false)} className="text-sm text-slate-400 hover:text-white">Back to login</button>
          </div>
          <form onSubmit={handleDistributorRegister} className="space-y-6 text-sm">
            <section>
              <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-emerald-400">1. Business &amp; Authentication Credentials</h3>
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="block text-xs font-semibold text-slate-300">Business / Contact Name *
                  <input required value={distributorForm.name} onChange={(event) => setDistributorForm((prev) => ({ ...prev, name: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
                </label>
                <label className="block text-xs font-semibold text-slate-300">Official Contact Phone *
                  <input required type="tel" value={distributorForm.phone} onChange={(event) => setDistributorForm((prev) => ({ ...prev, phone: event.target.value.replace(/[^0-9]/g, "") }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
                </label>
                <label className="block text-xs font-semibold text-slate-300">Login Email *
                  <input required type="email" value={distributorForm.email} onChange={(event) => setDistributorForm((prev) => ({ ...prev, email: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
                </label>
                <label className="block text-xs font-semibold text-slate-300">Secure Password *
                  <input required type="password" minLength={8} value={distributorForm.password} onChange={(event) => setDistributorForm((prev) => ({ ...prev, password: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
                  <span className="mt-1 block text-[11px] font-normal text-slate-400">At least 8 characters with uppercase and lowercase letters, a number, and a special character.</span>
                </label>
              </div>
            </section>

            <section className="border-t border-slate-800 pt-5">
              <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-emerald-400">2. Location &amp; Nepal Can Move (NCM) Logistics Integration</h3>
              {lookupError && <p role="alert" className="mb-3 rounded-lg bg-rose-950 px-3 py-2 text-xs text-rose-200">{lookupError}</p>}
              <div className="grid gap-4 sm:grid-cols-3">
                <label className="block text-xs font-semibold text-slate-300">Province *
                  <select required value={distributorForm.province} disabled={!locationLookups} onChange={(event) => {
                    const province = event.target.value;
                    setDistributorForm((prev) => ({ ...prev, province, district: getDistrictsForProvince(locationLookups, province)[0] || "", city: "", street: "" }));
                  }} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-3 text-sm text-white">
                    {(locationLookups?.provinces || []).map((province) => <option key={province} value={province}>{province}</option>)}
                  </select>
                </label>
                <label className="block text-xs font-semibold text-slate-300">District *
                  <select required value={distributorForm.district} disabled={!locationLookups} onChange={(event) => setDistributorForm((prev) => ({ ...prev, district: event.target.value, city: "", street: "" }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-3 text-sm text-white">
                    {getDistrictsForProvince(locationLookups, distributorForm.province).map((district) => <option key={district} value={district}>{district}</option>)}
                  </select>
                </label>
                <label className="block text-xs font-semibold text-slate-300">NCM Town / Branch *
                  <select required value={distributorForm.city} disabled={loadingDistributorBranches || distributorNcmBranches.length === 0} onChange={(event) => setDistributorForm((prev) => ({ ...prev, city: event.target.value, street: "" }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-3 text-sm text-white disabled:opacity-50">
                    <option value="">{loadingDistributorBranches ? "Loading branches..." : "Select NCM Branch"}</option>
                    {distributorNcmBranches.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
                  </select>
                </label>
              </div>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <label className="block text-xs font-semibold text-slate-300">Street / Covered Area *
                  <select required value={distributorForm.street} disabled={!distributorForm.city || distributorCoveredAreas.length === 0} onChange={(event) => setDistributorForm((prev) => ({ ...prev, street: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-3 text-sm text-white disabled:opacity-50">
                    <option value="">{distributorForm.city && distributorCoveredAreas.length === 0 ? "No covered areas returned by NCM" : "Select Covered Area"}</option>
                    {distributorCoveredAreas.map((area) => <option key={area} value={area}>{area}</option>)}
                  </select>
                </label>
                <label className="block text-xs font-semibold text-slate-300">Nearest Landmark / Unit Details *
                  <input required value={distributorForm.landmark} onChange={(event) => setDistributorForm((prev) => ({ ...prev, landmark: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
                </label>
                <label className="block text-xs font-semibold text-slate-300">Full Business / Warehouse Address
                  <input value={distributorForm.address} onChange={(event) => setDistributorForm((prev) => ({ ...prev, address: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
                </label>
                <label className="block text-xs font-semibold text-slate-300">Pickup Warehouse Address (For Courier)
                  <input value={distributorForm.pickupAddress} onChange={(event) => setDistributorForm((prev) => ({ ...prev, pickupAddress: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
                </label>
              </div>
            </section>

            <section className="border-t border-slate-800 pt-5">
              <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-emerald-400">3. Dispatch &amp; Handover Details</h3>
              <div className="grid gap-4 sm:grid-cols-3">
                <label className="block text-xs font-semibold text-slate-300">Pickup Contact Person
                  <input value={distributorForm.pickupContactName} onChange={(event) => setDistributorForm((prev) => ({ ...prev, pickupContactName: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
                </label>
                <label className="block text-xs font-semibold text-slate-300">Pickup Contact Phone
                  <input type="tel" value={distributorForm.pickupContactPhone} onChange={(event) => setDistributorForm((prev) => ({ ...prev, pickupContactPhone: event.target.value.replace(/[^0-9]/g, "") }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
                </label>
                <label className="block text-xs font-semibold text-slate-300">Pickup Availability Window
                  <input value={distributorForm.pickupWindow} onChange={(event) => setDistributorForm((prev) => ({ ...prev, pickupWindow: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
                </label>
              </div>
              <label className="mt-4 block text-xs font-semibold text-slate-300">Return &amp; Defect Handling Instructions
                <textarea rows={2} value={distributorForm.returnInstructions} onChange={(event) => setDistributorForm((prev) => ({ ...prev, returnInstructions: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 p-3 text-sm text-white" />
              </label>
            </section>

            <section className="grid gap-4 border-t border-slate-800 pt-5 sm:grid-cols-2">
              <label className="block text-xs font-semibold text-slate-300">Contract Start Date
                <input type="date" value={distributorForm.contractStartDate} onChange={(event) => setDistributorForm((prev) => ({ ...prev, contractStartDate: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
              </label>
              <label className="block text-xs font-semibold text-slate-300">Contract Expiry Date
                <input type="date" value={distributorForm.contractExpiryDate} onChange={(event) => setDistributorForm((prev) => ({ ...prev, contractExpiryDate: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white" />
              </label>
            </section>
            <button type="submit" disabled={registerLoading || !locationLookups} className="w-full rounded-xl bg-emerald-500 px-4 py-3 font-bold text-slate-950 disabled:opacity-50">
              {registerLoading ? "Submitting..." : "Submit distributor application"}
            </button>
          </form>
        </div>
      </div>
    );
  }

  if (showRegister) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center p-4 sm:p-6 text-slate-100">
        <div className="w-full max-w-4xl">
          <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-6 sm:p-10 shadow-2xl backdrop-blur-xl">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-8 pb-6 border-b border-slate-800">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
                  <Factory className="w-6 h-6" />
                </div>
                <div>
                  <h2 className="text-2xl font-black text-white tracking-tight">Register as Manufacturer</h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Join {storefrontBranding.storeName}&apos;s distributed apparel fulfillment network
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowRegister(false)}
                className="px-4 py-2 rounded-xl text-xs font-bold text-slate-400 hover:text-white bg-slate-800/80 hover:bg-slate-800 border border-slate-700/60 transition-all self-start sm:self-auto cursor-pointer"
              >
                ← Back to Login
              </button>
            </div>

            <form onSubmit={handleRegisterSubmit} className="space-y-6 text-sm">
              {/* Section 1: Business & Account Credentials */}
              <div>
                <h3 className="text-xs font-bold text-emerald-400 uppercase tracking-wider mb-3 flex items-center gap-2">
                  <Shield className="w-4 h-4" /> 1. Business &amp; Authentication Credentials
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Business / Factory Name *</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. Kathmandu Himalayan Textiles Pvt Ltd"
                      value={registerForm.businessName}
                      onChange={(e) => setRegisterForm({ ...registerForm, businessName: e.target.value })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Official Contact Phone *</label>
                    <input
                      type="tel"
                      required
                      placeholder="e.g. 9841234567"
                      value={registerForm.phone}
                      onChange={(e) => setRegisterForm({ ...registerForm, phone: e.target.value.replace(/[^0-9]/g, "") })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Tax Registration Type *</label>
                    <select
                      required
                      value={registerForm.taxIdType}
                      onChange={(e) => setRegisterForm({ ...registerForm, taxIdType: e.target.value })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white focus:outline-none focus:border-emerald-500 transition-colors"
                    >
                      <option value="PAN">PAN registered</option>
                      <option value="VAT">VAT registered</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">{registerForm.taxIdType || "PAN"} Number (9 digits) *</label>
                    <input
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      required
                      maxLength={9}
                      pattern="[0-9]{9}"
                      placeholder="123456789"
                      value={registerForm.taxIdNumber}
                      onChange={(e) => setRegisterForm({ ...registerForm, taxIdNumber: e.target.value.replace(/\D/g, "").slice(0, 9) })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Login Email *</label>
                    <input
                      type="email"
                      required
                      placeholder="factory@domain.com"
                      value={registerForm.email}
                      onChange={(e) => setRegisterForm({ ...registerForm, email: e.target.value })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Secure Password *</label>
                    <input
                      type="password"
                      required
                      minLength={8}
                      placeholder="••••••••"
                      value={registerForm.password}
                      onChange={(e) => setRegisterForm({ ...registerForm, password: e.target.value })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                    <p className="mt-1 text-[11px] text-slate-400">At least 8 characters with uppercase and lowercase letters, a number, and a special character.</p>
                  </div>
                </div>
              </div>

              {/* Section 2: Address & NCM Branch Selection (Identical customer checkout logic) */}
              <div className="pt-4 border-t border-slate-800">
                <h3 className="text-xs font-bold text-emerald-400 uppercase tracking-wider mb-3 flex items-center gap-2">
                  <MapPin className="w-4 h-4" /> 2. Location &amp; Nepal Can Move (NCM) Logistics Integration
                </h3>
                {lookupError && <p role="alert" className="mb-3 rounded-lg bg-rose-950 px-3 py-2 text-xs text-rose-200">{lookupError}</p>}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Province *</label>
                    <select
                      required
                      value={registerForm.province}
                      disabled={!locationLookups}
                      onChange={(e) => {
                        const nextProvince = e.target.value;
                        const nextDistrict = getDistrictsForProvince(locationLookups, nextProvince)[0] || "";
                        setRegisterForm({
                          ...registerForm,
                          province: nextProvince,
                          district: nextDistrict,
                          city: "",
                          street: "",
                        });
                      }}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-emerald-500 cursor-pointer"
                    >
                      {(locationLookups?.provinces || []).map((prov) => (
                        <option key={prov} value={prov} className="bg-slate-900 text-white">
                          {prov}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">District *</label>
                    <select
                      required
                      value={registerForm.district}
                      disabled={!locationLookups}
                      onChange={(e) => {
                        setRegisterForm({
                          ...registerForm,
                          district: e.target.value,
                          city: "",
                          street: "",
                        });
                      }}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-emerald-500 cursor-pointer"
                    >
                      {getDistrictsForProvince(locationLookups, registerForm.province).map((dist) => (
                        <option key={dist} value={dist} className="bg-slate-900 text-white">
                          {dist}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">NCM Town / Branch *</label>
                    <select
                      required
                      value={registerForm.city}
                      disabled={loadingNcmBranches || ncmBranches.length === 0}
                      onChange={(e) => setRegisterForm({ ...registerForm, city: e.target.value, street: "" })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-emerald-500 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <option value="" className="bg-slate-900 text-slate-400">
                        {loadingNcmBranches ? "Loading branches..." : "Select NCM Branch"}
                      </option>
                      {ncmBranches.map((branch) => (
                        <option key={branch} value={branch} className="bg-slate-900 text-white">
                          {branch}
                        </option>
                      ))}
                    </select>
                    {!loadingNcmBranches && ncmBranches.length === 0 && (
                      <p className="text-[10px] text-rose-400 mt-1">No NCM branch found for this district.</p>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Street / Covered Area *</label>
                    <select
                      required
                      value={registerForm.street}
                      disabled={!registerForm.city || coveredAreas.length === 0}
                      onChange={(e) => setRegisterForm({ ...registerForm, street: e.target.value })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-emerald-500 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <option value="" className="bg-slate-900 text-slate-400">
                        {registerForm.city && coveredAreas.length === 0
                          ? "No covered areas returned by NCM"
                          : "Select Covered Area"}
                      </option>
                      {coveredAreas.map((area) => (
                        <option key={area} value={area} className="bg-slate-900 text-white">
                          {area}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Nearest Landmark / Unit Details *</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. Near Industrial Area Gate 2, Ward 4"
                      value={registerForm.landmark}
                      onChange={(e) => setRegisterForm({ ...registerForm, landmark: e.target.value })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Full Factory / Warehouse Address</label>
                    <input
                      type="text"
                      placeholder="Factory building name, ward, road"
                      value={registerForm.address}
                      onChange={(e) => setRegisterForm({ ...registerForm, address: e.target.value })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Pickup Warehouse Address (For Courier)</label>
                    <input
                      type="text"
                      placeholder="Exact pickup gate/room address for courier rider"
                      value={registerForm.pickupAddress}
                      onChange={(e) => setRegisterForm({ ...registerForm, pickupAddress: e.target.value })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>
                </div>
              </div>

              {/* Section 3: Dispatch & Fulfillment Details */}
              <div className="pt-4 border-t border-slate-800">
                <h3 className="text-xs font-bold text-emerald-400 uppercase tracking-wider mb-3 flex items-center gap-2">
                  <Clock className="w-4 h-4" /> 3. Dispatch &amp; Handover Details
                </h3>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Pickup Contact Person</label>
                    <input
                      type="text"
                      placeholder="e.g. Ramesh Karki"
                      value={registerForm.pickupContactName}
                      onChange={(e) => setRegisterForm({ ...registerForm, pickupContactName: e.target.value })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Pickup Contact Phone</label>
                    <input
                      type="tel"
                      placeholder="e.g. 9800000000"
                      value={registerForm.pickupContactPhone}
                      onChange={(e) => setRegisterForm({ ...registerForm, pickupContactPhone: e.target.value.replace(/[^0-9]/g, "") })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">Pickup Availability Window</label>
                    <input
                      type="text"
                      placeholder="e.g. 10:00 AM - 5:00 PM"
                      value={registerForm.pickupWindow}
                      onChange={(e) => setRegisterForm({ ...registerForm, pickupWindow: e.target.value })}
                      className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>

                <div className="mt-4">
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">Return &amp; Defect Handling Instructions</label>
                  <textarea
                    rows={2}
                    placeholder="Instructions for courier return drop-offs or warehouse inspection protocol"
                    value={registerForm.returnInstructions}
                    onChange={(e) => setRegisterForm({ ...registerForm, returnInstructions: e.target.value })}
                    className="w-full bg-slate-950/80 border border-slate-800 rounded-xl p-3 text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>
              </div>

              {/* Section 4: Agreement Dates */}
              <div className="pt-4 border-t border-slate-800 grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">Contract Start Date</label>
                  <input
                    type="date"
                    value={registerForm.contractStartDate}
                    onChange={(e) => setRegisterForm({ ...registerForm, contractStartDate: e.target.value })}
                    className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white focus:outline-none focus:border-emerald-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">Contract Expiry Date</label>
                  <input
                    type="date"
                    value={registerForm.contractExpiryDate}
                    onChange={(e) => setRegisterForm({ ...registerForm, contractExpiryDate: e.target.value })}
                    className="w-full bg-slate-950/80 border border-slate-800 rounded-xl px-4 py-2.5 text-white focus:outline-none focus:border-emerald-500"
                  />
                </div>
              </div>

              <div className="pt-4 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowRegister(false)}
                  className="px-6 py-3 rounded-xl font-bold text-slate-400 hover:text-white bg-slate-800/80 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={registerLoading || !locationLookups}
                  className="px-8 py-3 rounded-xl font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 transition-all shadow-lg shadow-emerald-500/20 disabled:opacity-50 cursor-pointer flex items-center gap-2"
                >
                  {registerLoading ? (
                    <>
                      <div className="w-4 h-4 border-2 border-slate-950 border-t-transparent rounded-full animate-spin"></div>
                      <span>Submitting Registration...</span>
                    </>
                  ) : (
                    <>
                      <UserPlus className="w-4 h-4" />
                      <span>Submit Application for Review</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    );
  }

  if (loginStep !== "credentials") {
    return (
      <div className="relative flex min-h-[100svh] items-center justify-center overflow-hidden bg-slate-950 px-3 py-6 sm:p-4">
        <div className="absolute top-1/4 -left-32 w-96 h-96 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute bottom-1/4 -right-32 w-96 h-96 bg-blue-500/10 rounded-full blur-3xl pointer-events-none" />
        <div className="w-full max-w-md relative z-10">
          <div className="text-center mb-8">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 mb-4">
              {loginStep === "otp" ? <ShieldCheck className="w-8 h-8" /> : <Factory className="w-8 h-8" />}
            </div>
            <h1 className="text-2xl font-black text-white">{loginStep === "otp" ? "Verify your identity" : "Choose a delivery method"}</h1>
            <p className="text-sm text-slate-400 mt-2">{loginPortal === "DRIVER" ? "Driver workspace access verification" : loginPortal === "DISTRIBUTOR" ? "Distributor Hub access verification" : "Manufacturer Hub access verification"}</p>
          </div>
          <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-6 sm:p-8 shadow-2xl">
            {loginStep === "method" ? (
              <form onSubmit={handleSubmit} className="space-y-3">
                <p className="text-sm text-slate-300 mb-4">Choose where your one-time code should be sent.</p>
                {challenge?.availableMethods?.map((availableMethod) => {
                  const destination = availableMethod === "SMS" ? challenge.maskedPhone : challenge.maskedEmail;
                  const Icon = availableMethod === "SMS" ? Smartphone : MailCheck;
                  return (
                    <label key={availableMethod} className={`flex min-h-16 cursor-pointer items-center gap-3 rounded-xl border px-4 py-3 transition-colors ${method === availableMethod ? "border-emerald-400 bg-emerald-400/10" : "border-slate-700 hover:bg-slate-800"}`}>
                      <input type="radio" name="verification-method" value={availableMethod} checked={method === availableMethod} onChange={() => setMethod(availableMethod)} className="accent-emerald-400" />
                      <Icon className="w-5 h-5 shrink-0 text-emerald-300" />
                      <span className="text-sm font-semibold text-white">{availableMethod === "SMS" ? "Text message" : "Email"}</span>
                      <span className="ml-auto max-w-[55%] break-all text-right text-xs text-slate-400">{destination}</span>
                    </label>
                  );
                })}
                <button type="submit" disabled={loading || !method} className="mt-3 w-full rounded-xl bg-emerald-400 px-4 py-3 font-bold text-slate-950 hover:bg-emerald-300 disabled:opacity-50">
                  {loading ? "Sending code..." : "Send verification code"}
                </button>
                <button type="button" onClick={restartLogin} className="flex w-full items-center justify-center gap-2 py-2 text-sm text-slate-400 hover:text-white">
                  <ArrowLeft className="w-4 h-4" /> Back to sign in
                </button>
              </form>
            ) : (
              <form onSubmit={handleSubmit} className="space-y-5">
                <div className="text-center">
                  <p className="text-sm text-slate-400">Code sent to <span className="font-semibold text-slate-200">{method === "SMS" ? challenge?.maskedPhone : challenge?.maskedEmail}</span></p>
                </div>
                <div>
                  <OtpInput
                    id="manufacturer-otp"
                    label="One-time verification code"
                    value={otp}
                    onChange={setOtp}
                    length={challenge?.codeLength || 6}
                    autoFocus
                  />
                </div>
                <div className="flex items-center justify-between border-y border-slate-800 py-3 text-sm">
                  <span className="text-slate-400">{expiresIn ? "Code expires in" : "Code expired"}</span>
                  <span aria-live="polite" className={`font-mono font-semibold ${expiresIn ? "text-emerald-300" : "text-rose-300"}`}>{expiresIn ? formatCountdown(expiresIn) : "00:00"}</span>
                </div>
                <button type="submit" disabled={loading || otp.length !== (challenge?.codeLength || 6) || expiresIn === 0} className="w-full rounded-xl bg-emerald-400 px-4 py-3 font-bold text-slate-950 hover:bg-emerald-300 disabled:opacity-50">
                  {loading ? "Checking code..." : `Verify and enter ${loginPortal === "DRIVER" ? "Driver" : loginPortal === "DISTRIBUTOR" ? "Distributor" : "Manufacturer"} Workspace`}
                </button>
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span className="text-slate-400">Didn&apos;t receive the code?</span>
                  <button type="button" onClick={handleResend} disabled={loading || resendIn > 0} className="inline-flex items-center gap-1.5 font-semibold text-emerald-300 hover:text-emerald-200 disabled:text-slate-500">
                    <RefreshCw className="w-4 h-4" />{resendIn > 0 ? `Resend in ${formatCountdown(resendIn)}` : "Resend code"}
                  </button>
                </div>
                <button type="button" onClick={restartLogin} className="flex w-full items-center justify-center gap-2 py-1 text-sm text-slate-400 hover:text-white">
                  <ArrowLeft className="w-4 h-4" /> Start over
                </button>
              </form>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-[100svh] items-center justify-center overflow-hidden bg-slate-950 px-3 py-6 sm:p-4">
      {/* Background Glow */}
      <div className="absolute top-1/4 -left-32 w-96 h-96 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute bottom-1/4 -right-32 w-96 h-96 bg-blue-500/10 rounded-full blur-3xl pointer-events-none" />

      <div className="w-full max-w-md relative z-10">
        {/* Header */}
        <div className="text-center mb-8">
          {storefrontBranding.logoImage
            ? <img src={storefrontBranding.logoImage} alt={`${storefrontBranding.storeName} logo`} className="mx-auto mb-4 h-16 w-16 rounded-2xl object-contain shadow-lg shadow-emerald-500/5" />
            : <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 mb-4 shadow-lg shadow-emerald-500/5">
              <Factory className="w-8 h-8" />
            </div>}
          <h1 className="text-2xl font-black text-white tracking-tight">
            {loginPortal === "DRIVER" ? "Driver Workspace" : loginPortal === "DISTRIBUTOR" ? "Distributor Workspace" : "Manufacturer Hub"}
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            {storefrontBranding.storeName} · {loginPortal === "DRIVER" ? "Sign in to view and complete assigned deliveries" : `Sign in to manage your ${loginPortal === "DISTRIBUTOR" ? "distribution" : "manufacturing"} operations`}
          </p>
        </div>

        {/* Card */}
        <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-6 sm:p-8 shadow-2xl backdrop-blur-xl">
          <form onSubmit={handleSubmit} className="space-y-4">
            {loginStep === "credentials" && (
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider">
                Sign in as
                <select
                  value={loginPortal}
                  onChange={(event) => setLoginPortal(event.target.value)}
                  className="mt-1.5 w-full rounded-xl border border-slate-800 bg-slate-950/80 px-4 py-2.5 text-sm text-white outline-none focus:border-emerald-500"
                >
                  <option value="MANUFACTURER">Manufacturer</option>
                  <option value="DISTRIBUTOR">Distributor</option>
                  <option value="DRIVER">Delivery Driver</option>
                </select>
              </label>
            )}
            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                Email Address
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="email"
                  required
                  placeholder="manufacturer@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full bg-slate-950/80 border border-slate-800 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-1.5">
                Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="password"
                  required
                  placeholder="••••••••"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full bg-slate-950/80 border border-slate-800 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                />
              </div>
            </div>
            {loginStep === "credentials" && (
              <button
                type="button"
                onClick={() => setShowForgotPassword(true)}
                className="text-xs font-semibold text-emerald-400 hover:text-emerald-300"
              >
                Forgot password?
              </button>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full py-2.5 px-4 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold rounded-xl text-sm transition-all duration-200 flex items-center justify-center gap-2 shadow-lg shadow-emerald-500/20 disabled:opacity-50 cursor-pointer mt-2"
            >
              {loading ? (
                <div className="w-5 h-5 border-2 border-slate-950 border-t-transparent rounded-full animate-spin" />
              ) : (
                <>
                  <span>Sign In</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </form>

          {loginPortal !== "DRIVER" && (
            <div className="mt-6 pt-6 border-t border-slate-800 text-center">
              <p className="text-xs text-slate-400 mb-3">Choose how you want to partner with {storefrontBranding.storeName}</p>
              <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => { setRegistrationType("MANUFACTURER"); setShowRegister(true); }}
                  className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-400 hover:text-emerald-300 transition-colors cursor-pointer"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  <span>Register as manufacturer</span>
                </button>
                <button
                  type="button"
                  onClick={() => { setRegistrationType("DISTRIBUTOR"); setShowRegister(true); }}
                  className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-400 hover:text-emerald-300 transition-colors cursor-pointer"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  <span>Register as distributor</span>
                </button>
              </div>
            </div>
          )}

          <div className="mt-6 pt-4 border-t border-slate-800/60 flex items-center justify-center gap-2 text-slate-500 text-xs">
            <Shield className="w-3.5 h-3.5" />
            <span>Encrypted &amp; secure {loginPortal === "DRIVER" ? "driver" : "partner"} portal</span>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Login;
