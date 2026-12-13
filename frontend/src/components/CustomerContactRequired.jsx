import { useContext, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { ShopContext } from "../context/ShopContext";

const isValidNepalMobileNumber = (value = "") => {
  const digits = String(value || "").replace(/\D/g, "");
  const normalized = digits.replace(/^0+/, "").replace(/^977/, "");
  return /^9[78]\d{8}$/.test(normalized);
};

const CustomerContactRequired = () => {
  const {
    backendUrl,
    token,
    customerProfile,
    setCustomerProfile,
    setCustomerContactRequired,
    refreshCustomerProfile,
    getUserCart,
  } = useContext(ShopContext);
  const [phone, setPhone] = useState("");
  const [saving, setSaving] = useState(false);

  const submitPhone = async (event) => {
    event.preventDefault();
    if (!isValidNepalMobileNumber(phone)) {
      toast.error("Please enter a valid mobile number starting with 98 or 97.");
      return;
    }

    try {
      setSaving(true);
      const response = await axios.post(
        `${backendUrl}/api/user/profile/contact`,
        { phone: phone.trim() },
        { headers: { token } },
      );
      if (!response.data?.success) {
        toast.error(response.data?.message || "Unable to save your contact number.");
        return;
      }

      setCustomerProfile((currentProfile) => ({
        ...currentProfile,
        phone: response.data.phone,
      }));
      setCustomerContactRequired(false);
      await refreshCustomerProfile(token);
      await getUserCart(token);
      toast.success("Contact number saved. You can continue.");
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to save your contact number.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4">
      <section
        aria-labelledby="customer-contact-title"
        aria-modal="true"
        className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl"
        role="dialog"
      >
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-gray-500">One more step</p>
        <h2 id="customer-contact-title" className="mt-2 text-xl font-semibold text-gray-900">
          Add your contact number
        </h2>
        <p className="mt-2 text-sm leading-6 text-gray-600">
          {customerProfile?.firstName ? `Hi ${customerProfile.firstName}, ` : ""}
          add a valid Nepal mobile number to continue using your customer account.
        </p>
        <form className="mt-5 space-y-4" onSubmit={submitPhone}>
          <label className="block text-sm font-medium text-gray-700" htmlFor="required-customer-phone">
            Mobile number
          </label>
          <input
            autoComplete="tel"
            autoFocus
            className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm focus:border-black focus:outline-none"
            id="required-customer-phone"
            inputMode="tel"
            onChange={(event) => setPhone(event.target.value.replace(/[^0-9]/g, ""))}
            placeholder="e.g. 9800000000"
            required
            type="tel"
            value={phone}
          />
          <button
            className="w-full rounded-lg bg-black px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={saving}
            type="submit"
          >
            {saving ? "Saving..." : "Save and continue"}
          </button>
        </form>
      </section>
    </div>
  );
};

export default CustomerContactRequired;
