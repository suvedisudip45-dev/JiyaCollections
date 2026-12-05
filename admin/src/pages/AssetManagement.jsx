/* eslint-disable no-unused-vars */
import React, { useState, useEffect, useRef, useCallback } from "react";
import axios from "axios";
import PropTypes from "prop-types";
import { toast } from "react-toastify";
import { backendUrl, currency } from "../App";

const AssetManagement = ({ token }) => {
  const acquisitionRequest = useRef(null);
  const disposalRequest = useRef(null);
  const [assets, setAssets] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [depreciationPreview, setDepreciationPreview] = useState(null);
  const [historyAsset, setHistoryAsset] = useState(null);
  const [depreciationHistory, setDepreciationHistory] = useState([]);
  const [historyPagination, setHistoryPagination] = useState({ page: 1, totalPages: 0 });
  const [historyLoading, setHistoryLoading] = useState(false);

  // Modals
  const [showAddModal, setShowAddModal] = useState(false);
  const [showDamageModal, setShowDamageModal] = useState(false);
  const [showDepreciationPreview, setShowDepreciationPreview] = useState(false);
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [selectedAsset, setSelectedAsset] = useState(null);

  // Forms
  const [newAsset, setNewAsset] = useState({
    assetName: "",
    category: "COMPUTERS_IT",
    vendorName: "",
    invoiceNumber: "",
    purchaseDate: new Date().toISOString().split("T")[0],
    availableForUseDate: new Date().toISOString().split("T")[0],
    purchaseCost: "",
    salvageValue: "0",
    depreciationRate: "25",
    depreciationMethod: "WRITTEN_DOWN_VALUE_SLAB",
    usefulLifeMonths: "60",
    bookDepreciationMethod: "STRAIGHT_LINE",
    bookDepreciationRate: "25",
    settlementType: "FULL_CASH",
    paidAmount: "",
    paidFromAccountId: "",
  });

  const [damageForm, setDamageForm] = useState({
    status: "DAMAGED",
    damageNotes: "",
    reason: "",
  });

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      const [astRes, accRes] = await Promise.all([
        axios.get(`${backendUrl}/api/finance/fixed-assets`, { headers: { token } }),
        axios.get(`${backendUrl}/api/finance/treasury-accounts`, { headers: { token } }),
      ]);
      if (astRes.data.success) setAssets(astRes.data.assets || []);
      if (accRes.data.success) setAccounts(accRes.data.accounts || []);
    } catch (err) {
      console.error(err);
      toast.error("Failed to load fixed assets");
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (token) fetchData();
  }, [token, fetchData]);

  const handleCategoryChange = (cat) => {
    let rate = "25";
    if (cat === "COMPUTERS_IT" || cat === "FURNITURE_FIXTURES") rate = "25";
    else if (cat === "VEHICLES") rate = "20";
    else if (cat === "MACHINERY_EQUIPMENT") rate = "15";
    else if (cat === "LEASEHOLD_IMPROVEMENTS") rate = "5";

    setNewAsset({ ...newAsset, category: cat, depreciationRate: rate });
  };

  const handleCreateAsset = async (e) => {
    e.preventDefault();
    if (!newAsset.assetName || !newAsset.purchaseCost) {
      return toast.warn("Asset Name and Purchase Cost are required");
    }

    try {
      const signature = JSON.stringify(newAsset);
      if (!acquisitionRequest.current || acquisitionRequest.current.signature !== signature) {
        acquisitionRequest.current = { signature, key: crypto.randomUUID() };
      }
      const res = await axios.post(`${backendUrl}/api/finance/create-asset`, newAsset, {
        headers: { token, "Idempotency-Key": acquisitionRequest.current.key },
      });
      if (res.data.success) {
        acquisitionRequest.current = null;
        toast.success("Fixed asset registered");
        setShowAddModal(false);
        setNewAsset({
          assetName: "",
          category: "COMPUTERS_IT",
          vendorName: "",
          invoiceNumber: "",
          purchaseDate: new Date().toISOString().split("T")[0],
          availableForUseDate: new Date().toISOString().split("T")[0],
          purchaseCost: "",
          salvageValue: "0",
          depreciationRate: "25",
          depreciationMethod: "WRITTEN_DOWN_VALUE_SLAB",
          usefulLifeMonths: "60",
          bookDepreciationMethod: "STRAIGHT_LINE",
          bookDepreciationRate: "25",
          settlementType: "FULL_CASH",
          paidAmount: "",
          paidFromAccountId: "",
        });
        fetchData();
      } else {
        toast.error(res.data.message);
      }
    } catch (err) {
      toast.error(err.response?.data?.message || err.message);
    }
  };

  const handleOpenDepreciationPreview = async () => {
    try {
      setPreviewLoading(true);
      const res = await axios.get(`${backendUrl}/api/finance/fixed-assets/depreciation-preview`, {
        headers: { token },
      });
      if (!res.data.success) {
        toast.error(res.data.message || "Unable to preview depreciation");
        return;
      }
      setDepreciationPreview(res.data.preview);
      setShowDepreciationPreview(true);
    } catch (err) {
      toast.error(err.response?.data?.message || err.message);
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleRunDepreciation = async () => {
    if (!depreciationPreview?.previewHash || depreciationPreview.alreadyProcessed) return;
    try {
      const res = await axios.post(
        `${backendUrl}/api/finance/run-depreciation`,
        { previewHash: depreciationPreview.previewHash },
        { headers: { token } }
      );
      if (res.data.success && res.data.alreadyProcessed) {
        toast.info(res.data.message);
      } else if (res.data.success) {
        toast.success(`Book depreciation posted: ${currency}${Number(res.data.financialDepreciationTotal || 0).toLocaleString()}`);
        fetchData();
      } else {
        toast.error(res.data.message);
      }
      setShowDepreciationPreview(false);
      setDepreciationPreview(null);
    } catch (err) {
      toast.error(err.response?.data?.message || err.message);
    }
  };

  const handleOpenDepreciationHistory = async (asset, page = 1) => {
    try {
      setHistoryLoading(true);
      setHistoryAsset(asset);
      setShowHistoryModal(true);
      const res = await axios.get(
        `${backendUrl}/api/finance/fixed-assets/${encodeURIComponent(asset.id)}/depreciation-history?page=${page}&limit=50`,
        { headers: { token } }
      );
      if (!res.data.success) {
        toast.error(res.data.message || "Unable to load depreciation history");
        return;
      }
      setDepreciationHistory(res.data.entries || []);
      setHistoryPagination(res.data.pagination || { page: 1, totalPages: 0 });
    } catch (err) {
      toast.error(err.response?.data?.message || err.message);
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleDamageOrDisposal = async (e) => {
    e.preventDefault();
    if (!selectedAsset) return;

    try {
      const requestBody = {
        assetId: selectedAsset.id,
        ...damageForm,
      };
      const signature = JSON.stringify(requestBody);
      if (!disposalRequest.current || disposalRequest.current.signature !== signature) {
        disposalRequest.current = { signature, key: crypto.randomUUID() };
      }
      const res = await axios.post(
        `${backendUrl}/api/finance/damage-asset`,
        requestBody,
        { headers: { token, "Idempotency-Key": disposalRequest.current.key } }
      );
      if (res.data.success) {
        disposalRequest.current = null;
        toast.info(res.data.message);
        setShowDamageModal(false);
        setSelectedAsset(null);
        setDamageForm({ status: "DAMAGED", damageNotes: "", reason: "" });
        fetchData();
      } else {
        toast.error(res.data.message);
      }
    } catch (err) {
      toast.error(err.response?.data?.message || err.message);
    }
  };

  const activeAssets = assets.filter((a) => a.status === "ACTIVE");
  const totalGrossCost = activeAssets.reduce((acc, a) => acc + Number(a.purchaseCost || 0), 0);
  const totalAccDep = activeAssets.reduce((acc, a) => acc + Number(a.accumulatedDepreciation || 0), 0);
  const totalCurrentBook = activeAssets.reduce((acc, a) => acc + Number(a.currentBookValue || 0), 0);

  return (
    <div className="space-y-8 pb-12">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 bg-white p-6 rounded-2xl border border-slate-200/80 shadow-xs">
        <div>
          <div className="flex items-center gap-2">
            <span className="px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider bg-indigo-50 text-indigo-700 rounded-lg border border-indigo-200/60">
              Fixed Asset Register
            </span>
            <span className="text-xs font-medium text-slate-400">Separate financial and tax books</span>
          </div>
          <h1 className="text-2xl font-black text-slate-900 mt-1">Asset Management &amp; Depreciation</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Asset records, available-for-use dates, depreciation previews, and book history. Tax amounts are provisional estimates.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={handleOpenDepreciationPreview}
            disabled={previewLoading}
            className="flex items-center gap-2 px-4 py-2.5 bg-indigo-600 text-white text-xs font-bold rounded-xl hover:bg-indigo-700 transition-colors shadow-xs"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 14l-7 7m0 0l-7-7m7 7V3" />
            </svg>
            <span>{previewLoading ? "Preparing Preview..." : "Preview Period Depreciation"}</span>
          </button>

          <button
            onClick={() => setShowAddModal(true)}
            className="flex items-center gap-2 px-4 py-2.5 bg-slate-900 text-white text-xs font-bold rounded-xl hover:bg-slate-800 transition-colors shadow-xs"
          >
            <span>+ Purchase / Add Asset</span>
          </button>
        </div>
      </div>

      {/* SUMMARY BANNER */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="p-5 bg-white rounded-2xl border border-slate-200/80 shadow-xs">
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Active Asset Historical Cost</p>
          <p className="text-2xl font-black text-slate-900 mt-1">
            {currency}{totalGrossCost.toLocaleString()}
          </p>
          <p className="text-xs text-slate-400 mt-1">Gross capitalization value</p>
        </div>

        <div className="p-5 bg-white rounded-2xl border border-slate-200/80 shadow-xs">
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Book Accumulated Depreciation</p>
          <p className="text-2xl font-black text-amber-600 mt-1">
            {currency}{totalAccDep.toLocaleString()}
          </p>
          <p className="text-xs text-slate-400 mt-1">Financial reporting book</p>
        </div>

        <div className="p-5 bg-white rounded-2xl border border-slate-200/80 shadow-xs">
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Net Current Book Value</p>
          <p className="text-2xl font-black text-emerald-600 mt-1">
            {currency}{totalCurrentBook.toLocaleString()}
          </p>
          <p className="text-xs text-slate-400 mt-1">Active balance sheet asset base</p>
        </div>
      </div>

      {/* ASSET TABLE */}
      <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-xs">
        <div className="flex items-center justify-between pb-4 border-b border-slate-100">
          <div>
            <h2 className="text-base font-bold text-slate-900">Fixed Asset Master Register</h2>
            <p className="text-xs text-slate-400">Individual equipment, vehicle, and furniture ledger</p>
          </div>
          <span className="text-xs text-slate-400 font-semibold">{assets.length} Assets Listed</span>
        </div>

        <div className="overflow-x-auto mt-4">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="bg-slate-50 text-slate-500 uppercase tracking-wider font-semibold border-b border-slate-100">
                <th className="p-3">Asset Tag &amp; Name</th>
                <th className="p-3">Category / Tax Estimate</th>
                <th className="p-3">Purchase / Available Date</th>
                <th className="p-3 text-right">Cost Price</th>
                <th className="p-3">Book Method / Life</th>
                <th className="p-3 text-right">Book Acc. Dep.</th>
                <th className="p-3 text-right">Book Net Value</th>
                <th className="p-3 text-right">Tax WDV (Estimate)</th>
                <th className="p-3 text-center">Status</th>
                <th className="p-3 text-center">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700">
              {assets.length === 0 ? (
                <tr>
                  <td colSpan="10" className="p-6 text-center text-slate-400 font-medium">
                    No fixed assets registered yet. Click &quot;+ Purchase / Add Asset&quot; to begin.
                  </td>
                </tr>
              ) : (
                assets.map((ast) => (
                  <tr key={ast.id} className="hover:bg-slate-50/50 transition-colors">
                    <td className="p-3">
                      <p className="font-bold text-slate-900">{ast.assetName}</p>
                      <p className="text-[10px] font-mono text-slate-400">{ast.assetTag}</p>
                    </td>
                    <td className="p-3">
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700">
                        {ast.category}
                      </span>
                      <p className="mt-1 text-[10px] text-slate-500">
                        {ast.depreciationMethod} · {Number(ast.depreciationRate || 0)}% provisional
                      </p>
                    </td>
                    <td className="p-3 font-mono text-slate-500">
                      <p>{new Date(ast.purchaseDate).toLocaleDateString()}</p>
                      <p className="text-[10px] text-slate-400">Use: {new Date(ast.availableForUseDate).toLocaleDateString()}</p>
                    </td>
                    <td className="p-3 text-right font-semibold text-slate-900">
                      {currency}{Number(ast.purchaseCost).toLocaleString()}
                    </td>
                    <td className="p-3 text-[10px] text-slate-600">
                      <p className="font-semibold">{ast.bookDepreciationMethod?.replaceAll("_", " ") || "STRAIGHT LINE"}</p>
                      <p>{ast.usefulLifeMonths} months</p>
                    </td>
                    <td className="p-3 text-right text-amber-700 font-semibold">
                      {currency}{Number(ast.accumulatedDepreciation).toLocaleString()}
                    </td>
                    <td className="p-3 text-right font-black text-emerald-700">
                      {currency}{Number(ast.currentBookValue).toLocaleString()}
                    </td>
                    <td className="p-3 text-right font-semibold text-slate-600">
                      {currency}{Number(ast.taxWrittenDownValue ?? ast.currentBookValue).toLocaleString()}
                    </td>
                    <td className="p-3 text-center">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          ast.status === "ACTIVE"
                            ? "bg-emerald-50 text-emerald-700"
                            : ast.status === "DAMAGED"
                            ? "bg-rose-50 text-rose-700"
                            : "bg-slate-100 text-slate-700"
                        }`}
                      >
                        {ast.status}
                      </span>
                    </td>
                    <td className="p-3 text-center">
                      <div className="flex flex-col items-center gap-1">
                        <button
                          onClick={() => handleOpenDepreciationHistory(ast)}
                          className="px-2.5 py-1 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 font-semibold rounded-lg text-[11px] transition-colors"
                        >
                          History
                        </button>
                        {ast.status === "ACTIVE" ? (
                          <button
                            onClick={() => {
                              setSelectedAsset(ast);
                              setShowDamageModal(true);
                            }}
                            className="px-2.5 py-1 bg-rose-50 text-rose-700 hover:bg-rose-100 font-semibold rounded-lg text-[11px] transition-colors"
                          >
                            Damage / Dispose
                          </button>
                        ) : (
                          <span className="text-[10px] text-slate-400 italic">Disposed</span>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* MODAL: ADD / PURCHASE ASSET */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-xl border border-slate-200">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <h3 className="text-base font-bold text-slate-900">Add / Purchase Fixed Asset</h3>
              <button onClick={() => setShowAddModal(false)} className="text-slate-400 hover:text-slate-600">
                ✕
              </button>
            </div>

            {(() => {
              const cost = Number(newAsset.purchaseCost || 0);
              const activeAcc = accounts.find((a) => a.id === newAsset.paidFromAccountId);
              const requiredUpfront = newAsset.settlementType === "FULL_CASH"
                ? cost
                : newAsset.settlementType === "PARTIAL"
                  ? Number(newAsset.paidAmount || 0)
                  : 0;
              const remainingPayable = Math.max(0, cost - requiredUpfront);
              const isInsufficient = (newAsset.settlementType === "FULL_CASH" || newAsset.settlementType === "PARTIAL") && activeAcc && Number(activeAcc.currentBalance || 0) < requiredUpfront;

              return (
                <form onSubmit={handleCreateAsset} className="space-y-4 mt-4 text-xs">
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Asset Name *</label>
                    <input
                      type="text"
                      placeholder="e.g. MacBook Pro M3 (Design Team)"
                      value={newAsset.assetName}
                      onChange={(e) => setNewAsset({ ...newAsset, assetName: e.target.value })}
                      className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900 font-semibold"
                      required
                    />
                  </div>

                  {/* Vendor / Purchased From & Invoice */}
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">
                        Vendor / Purchased From <span className="text-rose-500">*</span>
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. Oliz Store Pvt Ltd"
                        value={newAsset.vendorName}
                        onChange={(e) => setNewAsset({ ...newAsset, vendorName: e.target.value })}
                        className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                        required
                      />
                    </div>

                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Vendor Invoice / Ref #</label>
                      <input
                        type="text"
                        placeholder="e.g. OLZ-9921"
                        value={newAsset.invoiceNumber}
                        onChange={(e) => setNewAsset({ ...newAsset, invoiceNumber: e.target.value })}
                        className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900 font-mono"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Asset Category</label>
                      <select
                        value={newAsset.category}
                        onChange={(e) => handleCategoryChange(e.target.value)}
                        className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900 font-medium"
                      >
                        <option value="COMPUTERS_IT">Computers &amp; IT</option>
                        <option value="FURNITURE_FIXTURES">Furniture &amp; Store Racks</option>
                        <option value="VEHICLES">Delivery Bikes / Vehicles</option>
                        <option value="MACHINERY_EQUIPMENT">Packaging Machinery</option>
                        <option value="LEASEHOLD_IMPROVEMENTS">Interior Fitout</option>
                      </select>
                    </div>

                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Purchase Date</label>
                      <input
                        type="date"
                        value={newAsset.purchaseDate}
                        onChange={(e) => setNewAsset({
                          ...newAsset,
                          purchaseDate: e.target.value,
                          availableForUseDate: newAsset.availableForUseDate === newAsset.purchaseDate
                            ? e.target.value
                            : newAsset.availableForUseDate,
                        })}
                        className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Available-for-Use Date *</label>
                      <input
                        type="date"
                        value={newAsset.availableForUseDate}
                        onChange={(e) => setNewAsset({ ...newAsset, availableForUseDate: e.target.value })}
                        className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                        required
                      />
                      <p className="mt-1 text-[10px] text-slate-400">Book and provisional tax schedules start no earlier than this date.</p>
                    </div>
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Useful Life (Months) *</label>
                      <input
                        type="number"
                        min="1"
                        max="1200"
                        value={newAsset.usefulLifeMonths}
                        onChange={(e) => setNewAsset({ ...newAsset, usefulLifeMonths: e.target.value })}
                        className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                        required
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Purchase Cost ({currency}) *</label>
                      <input
                        type="number"
                        placeholder="120000"
                        value={newAsset.purchaseCost}
                        onChange={(e) => setNewAsset({ ...newAsset, purchaseCost: e.target.value })}
                        className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900 font-bold"
                        required
                      />
                    </div>

                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Provisional Tax Rate (%)</label>
                      <input
                        type="number"
                        min="0"
                        max="100"
                        value={newAsset.depreciationRate}
                        onChange={(e) => setNewAsset({ ...newAsset, depreciationRate: e.target.value })}
                        className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Tax Estimate Method</label>
                      <select
                        value={newAsset.depreciationMethod}
                        onChange={(e) => setNewAsset({ ...newAsset, depreciationMethod: e.target.value })}
                        className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                      >
                        <option value="WRITTEN_DOWN_VALUE_SLAB">Reducing balance estimate</option>
                        <option value="STRAIGHT_LINE">Straight-line estimate</option>
                      </select>
                    </div>
                    <div className="flex items-end text-[10px] text-slate-500">
                      This setting is a planning estimate only; it does not apply IRD pooled-block rules.
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Financial Book Method *</label>
                      <select
                        value={newAsset.bookDepreciationMethod}
                        onChange={(e) => setNewAsset({ ...newAsset, bookDepreciationMethod: e.target.value })}
                        className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                      >
                        <option value="STRAIGHT_LINE">Straight line</option>
                        <option value="REDUCING_BALANCE">Reducing balance</option>
                      </select>
                    </div>
                    {newAsset.bookDepreciationMethod === "REDUCING_BALANCE" ? (
                      <div>
                        <label className="font-semibold text-slate-700 block mb-1">Book Annual Rate (%) *</label>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          value={newAsset.bookDepreciationRate}
                          onChange={(e) => setNewAsset({ ...newAsset, bookDepreciationRate: e.target.value })}
                          className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                          required
                        />
                      </div>
                    ) : (
                      <div>
                        <label className="font-semibold text-slate-700 block mb-1">Residual Value ({currency})</label>
                        <input
                          type="number"
                          min="0"
                          value={newAsset.salvageValue}
                          onChange={(e) => setNewAsset({ ...newAsset, salvageValue: e.target.value })}
                          className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                        />
                      </div>
                    )}
                  </div>
                  {newAsset.bookDepreciationMethod === "REDUCING_BALANCE" && (
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Residual Value ({currency})</label>
                      <input
                        type="number"
                        min="0"
                        value={newAsset.salvageValue}
                        onChange={(e) => setNewAsset({ ...newAsset, salvageValue: e.target.value })}
                        className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                      />
                    </div>
                  )}
                  <p className="text-[10px] text-amber-700">
                    Tax-book values are estimates for planning, not a Nepal IRD filing calculation. Confirm tax-block treatment with a qualified local adviser.
                  </p>

                  {/* SETTLEMENT MODE */}
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-2.5">
                    <label className="font-bold text-slate-800 block text-[11px] uppercase tracking-wider">
                      Payment Settlement &amp; Solvency
                    </label>

                    <div className="grid grid-cols-3 gap-2">
                      <button
                        type="button"
                        onClick={() => setNewAsset({ ...newAsset, settlementType: "FULL_CASH" })}
                        className={`p-2 rounded-lg text-xs font-bold border text-center transition-all ${
                          newAsset.settlementType === "FULL_CASH"
                            ? "bg-emerald-600 text-white border-emerald-600 shadow-xs"
                            : "bg-white text-slate-700 border-slate-200 hover:bg-slate-100"
                        }`}
                      >
                        💵 100% Cash
                      </button>
                      <button
                        type="button"
                        onClick={() => setNewAsset({ ...newAsset, settlementType: "PARTIAL" })}
                        className={`p-2 rounded-lg text-xs font-bold border text-center transition-all ${
                          newAsset.settlementType === "PARTIAL"
                            ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                            : "bg-white text-slate-700 border-slate-200 hover:bg-slate-100"
                        }`}
                      >
                        ⚖️ Partial Split
                      </button>
                      <button
                        type="button"
                        onClick={() => setNewAsset({ ...newAsset, settlementType: "CREDIT_PAYABLE" })}
                        className={`p-2 rounded-lg text-xs font-bold border text-center transition-all ${
                          newAsset.settlementType === "CREDIT_PAYABLE"
                            ? "bg-amber-600 text-white border-amber-600 shadow-xs"
                            : "bg-white text-slate-700 border-slate-200 hover:bg-slate-100"
                        }`}
                      >
                        📄 100% Credit
                      </button>
                    </div>

                    {newAsset.settlementType !== "CREDIT_PAYABLE" && (
                      <div className="grid grid-cols-2 gap-3 pt-1">
                        <div>
                          <label className="font-semibold text-slate-700 block mb-1">Disbursement Account</label>
                          <select
                            value={newAsset.paidFromAccountId}
                            onChange={(e) => setNewAsset({ ...newAsset, paidFromAccountId: e.target.value })}
                            className="w-full p-2 bg-white border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                            required
                          >
                            <option value="">Select Treasury Account...</option>
                            {accounts.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.accountName} ({currency}{Number(a.currentBalance).toLocaleString()})
                              </option>
                            ))}
                          </select>
                        </div>

                        {newAsset.settlementType === "PARTIAL" ? (
                          <div>
                            <label className="font-semibold text-slate-700 block mb-1">
                              Paid Amount ({currency}) <span className="text-rose-500">*</span>
                            </label>
                            <input
                              type="number"
                              min="1"
                              max={cost || 999999999}
                              placeholder="50000"
                              value={newAsset.paidAmount}
                              onChange={(e) => setNewAsset({ ...newAsset, paidAmount: e.target.value })}
                              className="w-full p-2 bg-white border border-slate-200 rounded-xl outline-hidden focus:border-slate-900 font-mono"
                              required
                            />
                          </div>
                        ) : (
                          <div className="flex items-end pb-1">
                            <span className="text-xs text-slate-500">
                              Full amount will be deducted from chosen account.
                            </span>
                          </div>
                        )}
                      </div>
                    )}

                    {isInsufficient && (
                      <div className="p-2 bg-rose-50 border border-rose-200 rounded-lg text-[11px] text-rose-700 font-bold">
                        ⚠️ Insufficient liquid funds! Available: {currency}{Number(activeAcc?.currentBalance || 0).toLocaleString()}, required: {currency}{requiredUpfront.toLocaleString()}.
                      </div>
                    )}

                    <div className="p-2 bg-white border border-slate-200 rounded-lg text-[11px] space-y-0.5">
                      <div className="flex justify-between font-bold text-slate-800">
                        <span>Paid Now (Liquid Bank):</span>
                        <span className="text-emerald-700 font-mono">{currency}{requiredUpfront.toLocaleString()}</span>
                      </div>
                      <div className="flex justify-between font-bold text-slate-800">
                        <span>Accounts Payable to Vendor:</span>
                        <span className="text-amber-700 font-mono">{currency}{remainingPayable.toLocaleString()}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => setShowAddModal(false)}
                      className="px-4 py-2 bg-slate-100 text-slate-600 rounded-xl hover:bg-slate-200"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={isInsufficient}
                      className="px-4 py-2 bg-slate-900 text-white font-bold rounded-xl hover:bg-slate-800 disabled:opacity-50"
                    >
                      Register Asset
                    </button>
                  </div>
                </form>
              );
            })()}
          </div>
        </div>
      )}

      {showDepreciationPreview && depreciationPreview && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-5xl w-full max-h-[90vh] overflow-hidden shadow-xl border border-slate-200 flex flex-col">
            <div className="flex items-center justify-between p-5 border-b border-slate-100">
              <div>
                <h3 className="text-base font-bold text-slate-900">Review Period Depreciation</h3>
                <p className="text-xs text-slate-500 mt-1">
                  BS period {depreciationPreview.periodName} · {new Date(depreciationPreview.periodStart).toLocaleDateString()} – {new Date(depreciationPreview.periodEnd).toLocaleDateString()}
                </p>
              </div>
              <button
                onClick={() => setShowDepreciationPreview(false)}
                className="text-slate-400 hover:text-slate-600"
                aria-label="Close depreciation preview"
              >
                ✕
              </button>
            </div>

            {depreciationPreview.alreadyProcessed ? (
              <div className="p-6 text-sm text-slate-600">
                This BS period has already been processed. No second posting is allowed.
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3 p-5">
                  <div className="p-4 rounded-xl bg-indigo-50 border border-indigo-100">
                    <p className="text-[11px] uppercase tracking-wide font-bold text-indigo-600">Financial book expense</p>
                    <p className="text-xl font-black text-indigo-900 mt-1">{currency}{Number(depreciationPreview.financialDepreciationTotal || 0).toLocaleString()}</p>
                  </div>
                  <div className="p-4 rounded-xl bg-amber-50 border border-amber-100">
                    <p className="text-[11px] uppercase tracking-wide font-bold text-amber-700">Provisional tax estimate</p>
                    <p className="text-xl font-black text-amber-900 mt-1">{currency}{Number(depreciationPreview.taxDepreciationTotal || 0).toLocaleString()}</p>
                  </div>
                </div>

                <div className="overflow-auto px-5 pb-4">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 bg-slate-50 text-slate-500 uppercase tracking-wide">
                      <tr>
                        <th className="p-3">Asset</th>
                        <th className="p-3 text-right">Eligible Days</th>
                        <th className="p-3 text-right">Book Depreciation</th>
                        <th className="p-3 text-right">Tax Estimate</th>
                        <th className="p-3 text-right">Closing Book Value</th>
                        <th className="p-3 text-right">Closing Tax WDV</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(depreciationPreview.entries || []).map((entry) => (
                        <tr key={entry.fixedAssetId}>
                          <td className="p-3">
                            <p className="font-semibold text-slate-800">{entry.assetName}</p>
                            <p className="text-[10px] text-slate-400">{entry.assetTag}</p>
                          </td>
                          <td className="p-3 text-right">{entry.depreciationDays}</td>
                          <td className="p-3 text-right">{currency}{Number(entry.financial.depreciationAmount).toLocaleString()}</td>
                          <td className="p-3 text-right">{currency}{Number(entry.tax.depreciationAmount).toLocaleString()}</td>
                          <td className="p-3 text-right">{currency}{Number(entry.financial.closingNetBookValue).toLocaleString()}</td>
                          <td className="p-3 text-right">{currency}{Number(entry.tax.closingNetBookValue).toLocaleString()}</td>
                        </tr>
                      ))}
                      {(!depreciationPreview.entries || depreciationPreview.entries.length === 0) && (
                        <tr>
                          <td colSpan="6" className="p-6 text-center text-slate-400">No depreciation is proposed for this period.</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            <div className="flex items-center justify-end gap-3 p-5 border-t border-slate-100 mt-auto">
              <button
                type="button"
                onClick={handleOpenDepreciationPreview}
                disabled={previewLoading}
                className="px-4 py-2 bg-slate-100 text-slate-700 font-semibold rounded-xl hover:bg-slate-200 disabled:opacity-50"
              >
                Refresh Preview
              </button>
              <button
                type="button"
                onClick={() => setShowDepreciationPreview(false)}
                className="px-4 py-2 bg-slate-100 text-slate-600 rounded-xl hover:bg-slate-200"
              >
                Close
              </button>
              {!depreciationPreview.alreadyProcessed && (
                <button
                  type="button"
                  onClick={handleRunDepreciation}
                  disabled={!depreciationPreview.previewHash}
                  className="px-4 py-2 bg-indigo-600 text-white font-bold rounded-xl hover:bg-indigo-700 disabled:opacity-50"
                >
                  Post This Period
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {showHistoryModal && historyAsset && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-4xl w-full max-h-[85vh] overflow-hidden shadow-xl border border-slate-200 flex flex-col">
            <div className="flex items-center justify-between p-5 border-b border-slate-100">
              <div>
                <h3 className="text-base font-bold text-slate-900">Depreciation History</h3>
                <p className="text-xs text-slate-500 mt-1">{historyAsset.assetTag} · {historyAsset.assetName}</p>
              </div>
              <button
                onClick={() => setShowHistoryModal(false)}
                className="text-slate-400 hover:text-slate-600"
                aria-label="Close depreciation history"
              >
                ✕
              </button>
            </div>
            <div className="overflow-auto p-5">
              {historyLoading ? (
                <p className="text-sm text-slate-500">Loading history...</p>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 text-slate-500 uppercase tracking-wide">
                    <tr>
                      <th className="p-3">Period</th>
                      <th className="p-3">Book</th>
                      <th className="p-3">Entry</th>
                      <th className="p-3 text-right">Days</th>
                      <th className="p-3 text-right">Depreciation</th>
                      <th className="p-3 text-right">Closing Balance</th>
                      <th className="p-3">Posting / Journal</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {depreciationHistory.map((entry) => (
                      <tr key={entry.id}>
                        <td className="p-3 font-mono">{entry.periodName}</td>
                        <td className="p-3">{entry.bookType}</td>
                        <td className="p-3">{entry.entryType.replaceAll("_", " ")}</td>
                        <td className="p-3 text-right">{entry.depreciationDays}</td>
                        <td className="p-3 text-right">{currency}{Number(entry.depreciationAmount).toLocaleString()}</td>
                        <td className="p-3 text-right">{currency}{Number(entry.closingNetBookValue).toLocaleString()}</td>
                        <td className="p-3">
                          <p>{entry.run?.status || "Opening balance"}</p>
                          {entry.run?.journalEntryId && (
                            <p className="text-[10px] text-slate-400 font-mono">{entry.run.journalEntryId}</p>
                          )}
                        </td>
                      </tr>
                    ))}
                    {!depreciationHistory.length && (
                      <tr>
                        <td colSpan="7" className="p-6 text-center text-slate-400">No depreciation history is available.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}
            </div>
            <div className="flex items-center justify-between p-5 border-t border-slate-100">
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <button
                  type="button"
                  disabled={historyLoading || historyPagination.page <= 1}
                  onClick={() => handleOpenDepreciationHistory(historyAsset, historyPagination.page - 1)}
                  className="px-3 py-1.5 bg-slate-100 rounded-lg disabled:opacity-40"
                >
                  Previous
                </button>
                <span>Page {historyPagination.page} of {historyPagination.totalPages}</span>
                <button
                  type="button"
                  disabled={historyLoading || historyPagination.page >= historyPagination.totalPages}
                  onClick={() => handleOpenDepreciationHistory(historyAsset, historyPagination.page + 1)}
                  className="px-3 py-1.5 bg-slate-100 rounded-lg disabled:opacity-40"
                >
                  Next
                </button>
              </div>
              <button
                type="button"
                onClick={() => setShowHistoryModal(false)}
                className="px-4 py-2 bg-slate-100 text-slate-600 rounded-xl hover:bg-slate-200"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: DAMAGE / DISPOSAL */}
      {showDamageModal && selectedAsset && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-slate-200">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <h3 className="text-base font-bold text-slate-900">Record Asset Damage / Disposal</h3>
              <button onClick={() => setShowDamageModal(false)} className="text-slate-400 hover:text-slate-600">
                ✕
              </button>
            </div>

            <form onSubmit={handleDamageOrDisposal} className="space-y-4 mt-4 text-xs">
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-100">
                <p className="font-bold text-slate-900">{selectedAsset.assetName}</p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Current Book Value: <span className="font-bold text-slate-800">{currency}{Number(selectedAsset.currentBookValue).toLocaleString()}</span>
                </p>
              </div>

              <div>
                <label className="font-semibold text-slate-700 block mb-1">Disposal / Impairment Status</label>
                <select
                  value={damageForm.status}
                  onChange={(e) => setDamageForm({ ...damageForm, status: e.target.value })}
                  className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900 font-bold"
                >
                  <option value="DAMAGED">🔴 Damaged Beyond Repair (Write-off)</option>
                  <option value="WRITTEN_OFF">⚪ Obsolete / Written-Off</option>
                </select>
              </div>
              <p className="text-[11px] text-amber-700">
                Asset sales and disposal proceeds are unavailable until tax and VAT treatment is approved.
              </p>

              <div>
                <label className="font-semibold text-slate-700 block mb-1">Damage / Disposal Notes</label>
                <textarea
                  rows="2"
                  placeholder="e.g. Broken display panel beyond economic repair"
                  value={damageForm.damageNotes}
                  onChange={(e) => setDamageForm({ ...damageForm, damageNotes: e.target.value })}
                  className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 block mb-1">Reason for approval *</label>
                <textarea
                  rows="3"
                  placeholder="Explain why this asset should be written off"
                  value={damageForm.reason}
                  onChange={(e) => setDamageForm({ ...damageForm, reason: e.target.value })}
                  className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-hidden focus:border-slate-900"
                  required
                  minLength={3}
                  maxLength={2000}
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowDamageModal(false)}
                  className="px-4 py-2 bg-slate-100 text-slate-600 rounded-xl hover:bg-slate-200"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-rose-600 text-white font-bold rounded-xl hover:bg-rose-700"
                >
                  Confirm Disposal
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

AssetManagement.propTypes = {
  token: PropTypes.string.isRequired,
};

export default AssetManagement;
