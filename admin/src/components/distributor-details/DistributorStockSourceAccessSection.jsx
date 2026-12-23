import { useCallback, useEffect, useMemo, useState } from "react";
import axios from "axios";
import PropTypes from "prop-types";
import { toast } from "react-toastify";
import { backendUrl } from "../../App";

const sortIds = (ids) => [...ids].sort();
const sameIds = (left, right) => {
  const sortedLeft = sortIds(left);
  const sortedRight = sortIds(right);
  return sortedLeft.length === sortedRight.length &&
    sortedLeft.every((id, index) => id === sortedRight[index]);
};

const DistributorStockSourceAccessSection = ({ distributorId, token }) => {
  const [manufacturers, setManufacturers] = useState([]);
  const [manufacturerIds, setManufacturerIds] = useState([]);
  const [allowAdminHubStockRequests, setAllowAdminHubStockRequests] = useState(false);
  const [savedAccess, setSavedAccess] = useState({
    manufacturerIds: [],
    allowAdminHubStockRequests: false,
  });
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState("");

  const endpoint = `${backendUrl}/api/admin/distributors/${distributorId}/stock-source-access`;
  const loadAccess = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const { data } = await axios.get(endpoint, { headers: { token } });
      if (!data?.success || !Array.isArray(data.manufacturers) || !Array.isArray(data.access?.manufacturerIds)) {
        throw new Error(data?.message || "The stock source access response is invalid.");
      }
      const nextIds = sortIds(data.access.manufacturerIds);
      const nextAdminHubAccess = data.access.allowAdminHubStockRequests === true;
      setManufacturers(data.manufacturers);
      setManufacturerIds(nextIds);
      setAllowAdminHubStockRequests(nextAdminHubAccess);
      setSavedAccess({
        manufacturerIds: nextIds,
        allowAdminHubStockRequests: nextAdminHubAccess,
      });
    } catch (error) {
      const message = error.response?.data?.message || error.message || "Could not load stock source access.";
      setLoadError(message);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  }, [endpoint, token]);

  useEffect(() => {
    loadAccess();
  }, [loadAccess]);

  const filteredManufacturers = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return manufacturers.filter((manufacturer) =>
      `${manufacturer.name} ${manufacturer.city || ""}`.toLocaleLowerCase().includes(query)
    );
  }, [manufacturers, search]);

  const isDirty = savedAccess.allowAdminHubStockRequests !== allowAdminHubStockRequests ||
    !sameIds(savedAccess.manufacturerIds, manufacturerIds);

  const toggleManufacturer = (manufacturerId) => {
    setManufacturerIds((current) => current.includes(manufacturerId)
      ? current.filter((id) => id !== manufacturerId)
      : [...current, manufacturerId]);
  };

  const saveAccess = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      const { data } = await axios.put(endpoint, {
        manufacturerIds,
        allowAdminHubStockRequests,
      }, { headers: { token } });
      if (!data?.success || !Array.isArray(data.access?.manufacturerIds)) {
        throw new Error(data?.message || "The stock source access update was not confirmed.");
      }
      const nextIds = sortIds(data.access.manufacturerIds);
      const nextAdminHubAccess = data.access.allowAdminHubStockRequests === true;
      setManufacturerIds(nextIds);
      setAllowAdminHubStockRequests(nextAdminHubAccess);
      setSavedAccess({
        manufacturerIds: nextIds,
        allowAdminHubStockRequests: nextAdminHubAccess,
      });
      toast.success(data.message || "Stock request access saved.");
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Could not save stock source access.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <header>
        <h2 className="text-lg font-bold text-slate-900">Allowed stock request sources</h2>
        <p className="mt-1 max-w-3xl text-sm text-slate-600">
          Only selected manufacturers and Admin Hub will be visible to this distributor for replenishment requests.
          Requests to every unselected source are blocked by the backend.
        </p>
      </header>

      {loadError && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
          <span>{loadError}</span>
          <button type="button" onClick={loadAccess} className="font-bold underline">Retry</button>
        </div>
      )}

      <form onSubmit={saveAccess} className="space-y-4">
        <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4">
          <input
            type="checkbox"
            checked={allowAdminHubStockRequests}
            onChange={(event) => setAllowAdminHubStockRequests(event.target.checked)}
            disabled={loading || saving}
            className="mt-1 h-4 w-4 accent-amber-700"
          />
          <span>
            <span className="block text-sm font-bold text-amber-950">Admin Hub</span>
            <span className="mt-0.5 block text-xs text-amber-800">Allow this distributor to request available stock from Admin Hub.</span>
          </span>
        </label>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-slate-900">Manufacturers</h3>
            <p className="mt-1 text-xs text-slate-500">{manufacturerIds.length} source{manufacturerIds.length === 1 ? "" : "s"} selected</p>
          </div>
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search manufacturers"
            aria-label="Search manufacturers"
            className="w-full max-w-sm rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </div>

        {loading ? (
          <p className="rounded-lg bg-slate-50 p-6 text-center text-sm text-slate-500">Loading source permissions…</p>
        ) : manufacturers.length === 0 ? (
          <p className="rounded-lg bg-slate-50 p-6 text-center text-sm text-slate-500">No manufacturers are available.</p>
        ) : filteredManufacturers.length === 0 ? (
          <p className="rounded-lg bg-slate-50 p-6 text-center text-sm text-slate-500">No manufacturers match this search.</p>
        ) : (
          <div className="grid max-h-[28rem] gap-2 overflow-y-auto rounded-xl border border-slate-200 p-3 sm:grid-cols-2">
            {filteredManufacturers.map((manufacturer) => (
              <label key={manufacturer.id} className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-100 p-3 hover:bg-slate-50">
                <input
                  type="checkbox"
                  checked={manufacturerIds.includes(manufacturer.id)}
                  onChange={() => toggleManufacturer(manufacturer.id)}
                  disabled={saving}
                  className="mt-1 h-4 w-4 accent-indigo-700"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-slate-900">{manufacturer.name}</span>
                  <span className="mt-0.5 block text-xs text-slate-500">
                    {manufacturer.city || "Location not listed"} · {manufacturer.isActive ? "Active" : "Inactive"}
                  </span>
                </span>
              </label>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-slate-100 pt-4">
          <button
            type="button"
            onClick={loadAccess}
            disabled={loading || saving || !isDirty}
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Discard changes
          </button>
          <button
            type="submit"
            disabled={loading || saving || !isDirty}
            className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save source access"}
          </button>
        </div>
      </form>
    </section>
  );
};

DistributorStockSourceAccessSection.propTypes = {
  distributorId: PropTypes.string.isRequired,
  token: PropTypes.string.isRequired,
};

export default DistributorStockSourceAccessSection;
