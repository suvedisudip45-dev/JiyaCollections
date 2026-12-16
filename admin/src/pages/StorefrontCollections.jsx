/* eslint-disable react/prop-types */
import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { Layers, Plus, RefreshCw, Save } from "lucide-react";
import { backendUrl } from "../App";
import { toast } from "react-toastify";

const COLLECTION_IMAGE_EXTENSIONS = {
  "image/jpeg": [".jpg", ".jpeg", ".jfif"],
  "image/png": [".png"],
  "image/webp": [".webp"],
  "image/avif": [".avif"],
};
const MAX_COLLECTION_IMAGE_SIZE = 10 * 1024 * 1024;
const COLLECTION_IMAGE_ACCEPT = "image/jpeg,.jpg,.jpeg,.jfif,image/png,.png,image/webp,.webp,image/avif,.avif";

const validateCollectionImageFile = (file) => {
  const dotIndex = file.name.lastIndexOf(".");
  const extension = dotIndex >= 0 ? file.name.slice(dotIndex).toLowerCase() : "";
  const mimeType = String(file.type || "").toLowerCase();
  if (!COLLECTION_IMAGE_EXTENSIONS[mimeType]?.includes(extension)) {
    return "Choose a JPG, PNG, WebP, or AVIF image with a matching file extension.";
  }
  const baseName = file.name.slice(0, -extension.length);
  if (!baseName) return "Choose an image with a valid filename.";
  if (baseName.includes(".")) {
    return "Files with multiple extensions are not allowed.";
  }
  if (!file.size) return "The selected image is empty.";
  if (file.size > MAX_COLLECTION_IMAGE_SIZE) return "Images must be 10 MB or smaller.";
  return "";
};

const EMPTY_FORM = {
  name: "",
  slug: "",
  type: "CURATED",
  description: "",
  cardImage: "",
  bannerImage: "",
  sortOrder: "0",
  startsAt: "",
  endsAt: "",
  isFeatured: false,
  isPublished: false,
  rightsHolderName: "",
  rightsReference: "",
  rightsApprovedAt: "",
  rightsValidUntil: "",
};

const asLocalDateTime = (value) => {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

const StorefrontCollections = ({ token }) => {
  const [collections, setCollections] = useState([]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploadingImage, setUploadingImage] = useState("");

  const fetchCollections = useCallback(async () => {
    setLoading(true);
    try {
      const response = await axios.get(`${backendUrl}/api/storefront-collections/admin`, {
        headers: { token },
      });
      if (!response.data.success) throw new Error(response.data.message || "Unable to load collections.");
      setCollections(response.data.collections || []);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to load collections.");
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    fetchCollections();
  }, [fetchCollections]);

  const updateField = (field, value) => {
    setForm((current) => ({ ...current, [field]: value }));
  };

  const uploadCollectionImage = async (event, field) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;

    const validationError = validateCollectionImageFile(file);
    if (validationError) {
      toast.error(validationError);
      input.value = "";
      return;
    }

    const formData = new FormData();
    formData.append("image", file);
    setUploadingImage(field);
    try {
      const response = await axios.post(
        `${backendUrl}/api/storefront-collections/admin/upload-image`,
        formData,
        { headers: { token, "Content-Type": "multipart/form-data" } },
      );
      if (!response.data?.success || !response.data.imageUrl) {
        throw new Error(response.data?.message || "Unable to upload the selected image.");
      }
      updateField(field, response.data.imageUrl);
      toast.success("Collection image uploaded to Cloudinary.");
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to upload the selected image.");
    } finally {
      setUploadingImage("");
      input.value = "";
    }
  };

  const resetForm = () => {
    setForm(EMPTY_FORM);
    setEditingId("");
  };

  const editCollection = (collection) => {
    setEditingId(collection.id);
    setForm({
      name: collection.name || "",
      slug: collection.slug || "",
      type: collection.type || "CURATED",
      description: collection.description || "",
      cardImage: collection.cardImage || "",
      bannerImage: collection.bannerImage || "",
      sortOrder: String(collection.sortOrder ?? 0),
      startsAt: asLocalDateTime(collection.startsAt),
      endsAt: asLocalDateTime(collection.endsAt),
      isFeatured: Boolean(collection.isFeatured),
      isPublished: Boolean(collection.isPublished),
      rightsHolderName: collection.rightsHolderName || "",
      rightsReference: collection.rightsReference || "",
      rightsApprovedAt: asLocalDateTime(collection.rightsApprovedAt),
      rightsValidUntil: asLocalDateTime(collection.rightsValidUntil),
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      const endpoint = editingId
        ? `${backendUrl}/api/storefront-collections/admin/${editingId}`
        : `${backendUrl}/api/storefront-collections/admin`;
      const response = await axios({
        method: editingId ? "put" : "post",
        url: endpoint,
        headers: { token },
        data: {
          ...form,
          slug: form.slug || form.name,
          sortOrder: Number(form.sortOrder),
        },
      });
      if (!response.data.success) throw new Error(response.data.message || "Unable to save collection.");
      toast.success(response.data.message || "Collection saved.");
      resetForm();
      await fetchCollections();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to save collection.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <header className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <div className="flex items-center gap-2">
            <Layers className="h-5 w-5 text-indigo-600" />
            <h1 className="text-xl font-bold text-slate-900">Storefront Collections</h1>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Curate collaboration, handmade, and editorial collections independently of product categories and inventory.
          </p>
        </div>
        <button
          type="button"
          onClick={fetchCollections}
          disabled={loading}
          className="inline-flex items-center gap-2 self-start rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50 sm:self-auto"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </button>
      </header>

      <form onSubmit={handleSubmit} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <h2 className="text-sm font-bold text-slate-900">{editingId ? "Edit collection" : "Create collection"}</h2>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              disabled={Boolean(uploadingImage)}
              className="text-xs font-semibold text-slate-500 hover:text-slate-900 disabled:opacity-50"
            >
              Cancel editing
            </button>
          )}
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="text-xs font-semibold text-slate-700">
            Collection name *
            <input
              required
              maxLength={191}
              value={form.name}
              onChange={(event) => updateField("name", event.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs font-semibold text-slate-700">
            URL slug
            <input
              maxLength={191}
              value={form.slug}
              onChange={(event) => updateField("slug", event.target.value)}
              placeholder="Generated from collection name if blank"
              className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs font-semibold text-slate-700">
            Collection type *
            <select
              value={form.type}
              onChange={(event) => updateField("type", event.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm"
            >
              <option value="CURATED">Curated</option>
              <option value="COLLABORATION">Licensed collaboration</option>
              <option value="HANDMADE">Handmade</option>
            </select>
          </label>
          <label className="text-xs font-semibold text-slate-700 sm:col-span-2 lg:col-span-3">
            Description
            <textarea
              rows={3}
              maxLength={5000}
              value={form.description}
              onChange={(event) => updateField("description", event.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm"
            />
          </label>
          <div className="text-xs font-semibold text-slate-700">
            <label htmlFor="collection-card-image">Card image</label>
            <input
              id="collection-card-image"
              type="file"
              accept={COLLECTION_IMAGE_ACCEPT}
              disabled={saving || Boolean(uploadingImage)}
              onChange={(event) => uploadCollectionImage(event, "cardImage")}
              className="mt-1 block w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs disabled:opacity-50"
            />
            <p className="mt-1 text-[10px] font-normal text-slate-500">JPG, PNG, WebP, or AVIF · maximum 10 MB</p>
            {uploadingImage === "cardImage" && <p className="mt-1 text-[10px] text-indigo-600">Uploading card image...</p>}
            {form.cardImage && (
              <div className="mt-2 flex items-center gap-2">
                <img src={form.cardImage} alt="Collection card preview" className="h-16 w-24 rounded-md object-cover" />
                <button
                  type="button"
                  onClick={() => updateField("cardImage", "")}
                  disabled={saving || Boolean(uploadingImage)}
                  className="text-[10px] font-bold text-rose-600 hover:text-rose-800 disabled:opacity-50"
                >
                  Remove
                </button>
              </div>
            )}
          </div>
          <div className="text-xs font-semibold text-slate-700 sm:col-span-2">
            <label htmlFor="collection-banner-image">Banner image</label>
            <input
              id="collection-banner-image"
              type="file"
              accept={COLLECTION_IMAGE_ACCEPT}
              disabled={saving || Boolean(uploadingImage)}
              onChange={(event) => uploadCollectionImage(event, "bannerImage")}
              className="mt-1 block w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs disabled:opacity-50"
            />
            <p className="mt-1 text-[10px] font-normal text-slate-500">JPG, PNG, WebP, or AVIF · maximum 10 MB</p>
            {uploadingImage === "bannerImage" && <p className="mt-1 text-[10px] text-indigo-600">Uploading banner image...</p>}
            {form.bannerImage && (
              <div className="mt-2 flex items-center gap-2">
                <img src={form.bannerImage} alt="Collection banner preview" className="h-20 w-40 rounded-md object-cover" />
                <button
                  type="button"
                  onClick={() => updateField("bannerImage", "")}
                  disabled={saving || Boolean(uploadingImage)}
                  className="text-[10px] font-bold text-rose-600 hover:text-rose-800 disabled:opacity-50"
                >
                  Remove
                </button>
              </div>
            )}
          </div>
          <label className="text-xs font-semibold text-slate-700">
            Sort order
            <input
              type="number"
              min="0"
              step="1"
              value={form.sortOrder}
              onChange={(event) => updateField("sortOrder", event.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs font-semibold text-slate-700">
            Starts at
            <input
              type="datetime-local"
              value={form.startsAt}
              onChange={(event) => updateField("startsAt", event.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm"
            />
          </label>
          <label className="text-xs font-semibold text-slate-700">
            Ends at
            <input
              type="datetime-local"
              value={form.endsAt}
              onChange={(event) => updateField("endsAt", event.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm"
            />
          </label>
        </div>

        {form.type === "COLLABORATION" && (
          <fieldset className="grid gap-3 rounded-xl border border-amber-200 bg-amber-50/60 p-3 sm:grid-cols-2">
            <legend className="px-1 text-xs font-bold text-amber-900">Internal licensing record</legend>
            <label className="text-xs font-semibold text-slate-700">
              Rights holder
              <input
                maxLength={191}
                value={form.rightsHolderName}
                onChange={(event) => updateField("rightsHolderName", event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
              />
            </label>
            <label className="text-xs font-semibold text-slate-700">
              License / approval reference
              <input
                maxLength={191}
                value={form.rightsReference}
                onChange={(event) => updateField("rightsReference", event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
              />
            </label>
            <label className="text-xs font-semibold text-slate-700">
              Rights approved at
              <input
                type="datetime-local"
                value={form.rightsApprovedAt}
                onChange={(event) => updateField("rightsApprovedAt", event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
              />
            </label>
            <label className="text-xs font-semibold text-slate-700">
              Rights valid until
              <input
                type="datetime-local"
                value={form.rightsValidUntil}
                onChange={(event) => updateField("rightsValidUntil", event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
              />
            </label>
            <p className="text-[11px] leading-relaxed text-amber-900 sm:col-span-2">
              This licensing data is admin-only. Publishing a collaboration requires current approval details.
            </p>
          </fieldset>
        )}

        <div className="flex flex-wrap gap-3">
          <label className="inline-flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-700">
            <input
              type="checkbox"
              checked={form.isFeatured}
              onChange={(event) => updateField("isFeatured", event.target.checked)}
              className="h-4 w-4 accent-indigo-600"
            />
            Feature on home page
          </label>
          <label className="inline-flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-700">
            <input
              type="checkbox"
              checked={form.isPublished}
              onChange={(event) => updateField("isPublished", event.target.checked)}
              className="h-4 w-4 accent-indigo-600"
            />
            Publish
          </label>
        </div>

        <button
          type="submit"
          disabled={saving || Boolean(uploadingImage)}
          className="inline-flex items-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-bold text-white hover:bg-slate-700 disabled:opacity-50"
        >
          {editingId ? <Save className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
          {saving ? "Saving..." : editingId ? "Save collection" : "Create collection"}
        </button>
      </form>

      <section className="space-y-3">
        <h2 className="text-sm font-bold text-slate-900">Existing collections</h2>
        {loading ? (
          <p className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-500">Loading collections...</p>
        ) : collections.length ? (
          <div className="grid gap-3 md:grid-cols-2">
            {collections.map((collection) => (
              <article key={collection.id} className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
                {(collection.cardImage || collection.bannerImage) && (
                  <img
                    src={collection.cardImage || collection.bannerImage}
                    alt=""
                    className="h-36 w-full object-cover"
                  />
                )}
                <div className="space-y-3 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="font-bold text-slate-900">{collection.name}</h3>
                      <p className="text-xs text-slate-500">/collections/{collection.slug}</p>
                    </div>
                    <span className={`rounded-full px-2.5 py-1 text-[10px] font-bold uppercase ${
                      collection.isPublished ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-600"
                    }`}>
                      {collection.isPublished ? "Published" : "Draft"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-slate-500">
                    <span>{collection.type} · order {collection.sortOrder}</span>
                    <span>{collection._count?.products || 0} assigned products</span>
                  </div>
                  {collection.type === "COLLABORATION" && (
                    <p className="text-[11px] text-amber-800">
                      Rights: {collection.rightsHolderName || "not recorded"} · valid through{" "}
                      {collection.rightsValidUntil ? new Date(collection.rightsValidUntil).toLocaleDateString() : "not recorded"}
                    </p>
                  )}
                  <button
                    type="button"
                    onClick={() => editCollection(collection)}
                    className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
                  >
                    Edit collection
                  </button>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <p className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-500">
            No collections have been created.
          </p>
        )}
      </section>
    </div>
  );
};

export default StorefrontCollections;
