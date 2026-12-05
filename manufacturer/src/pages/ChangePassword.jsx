import { useState } from "react";
import axios from "axios";
import { KeyRound, Loader2 } from "lucide-react";
import { toast } from "react-toastify";
import { useManufacturer } from "../context/ManufacturerContext";
import { encryptPassword, getPasswordPolicyError } from "../utils/passwordEncryption";

const ChangePassword = () => {
  const { backendUrl, token } = useManufacturer();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (event) => {
    event.preventDefault();
    const policyError = getPasswordPolicyError(newPassword);
    if (policyError) {
      toast.error(policyError);
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error("New passwords do not match.");
      return;
    }
    if (newPassword === currentPassword) {
      toast.error("New password must be different from the current password.");
      return;
    }

    setSaving(true);
    try {
      const [currentPasswordEnvelope, newPasswordEnvelope] = await Promise.all([
        encryptPassword(currentPassword, "PASSWORD_CHANGE_CURRENT", backendUrl),
        encryptPassword(newPassword, "PASSWORD_CHANGE_NEW", backendUrl),
      ]);
      const response = await axios.post(
        `${backendUrl}/api/auth/change-password`,
        { currentPasswordEnvelope, newPasswordEnvelope },
        { headers: { token } },
      );
      if (!response.data?.success) {
        throw new Error(response.data?.message || "Password could not be changed.");
      }
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      toast.success("Password changed successfully.");
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Password could not be changed.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="mx-auto max-w-2xl rounded-2xl border border-[#dedbd3] bg-white p-5 shadow-sm sm:p-8">
      <div className="mb-6 flex items-center gap-3 border-b border-[#dedbd3] pb-5">
        <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700">
          <KeyRound className="h-5 w-5" aria-hidden="true" />
        </span>
        <div>
          <h1 className="text-xl font-bold text-[#171717]">Change password</h1>
          <p className="mt-1 text-sm text-[#777]">Choose a strong password for your portal account.</p>
        </div>
      </div>

      <form className="space-y-4" onSubmit={handleSubmit}>
        <label className="block text-sm font-medium text-[#383838]">
          Current password
          <input
            type="password"
            autoComplete="current-password"
            required
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            className="mt-1.5 w-full rounded-lg border border-[#dedbd3] px-3 py-2.5 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
          />
        </label>
        <label className="block text-sm font-medium text-[#383838]">
          New password
          <input
            type="password"
            autoComplete="new-password"
            required
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            className="mt-1.5 w-full rounded-lg border border-[#dedbd3] px-3 py-2.5 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
          />
        </label>
        <label className="block text-sm font-medium text-[#383838]">
          Confirm new password
          <input
            type="password"
            autoComplete="new-password"
            required
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            className="mt-1.5 w-full rounded-lg border border-[#dedbd3] px-3 py-2.5 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
          />
        </label>
        <p className="text-xs leading-5 text-[#777]">
          Use at least 8 characters, including uppercase and lowercase letters, a number, and a special character.
        </p>
        <button
          type="submit"
          disabled={saving}
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-emerald-700 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-emerald-800 disabled:cursor-wait disabled:opacity-60"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <KeyRound className="h-4 w-4" aria-hidden="true" />}
          {saving ? "Updating..." : "Update password"}
        </button>
      </form>
    </section>
  );
};

export default ChangePassword;
