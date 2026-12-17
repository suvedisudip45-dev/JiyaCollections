/* eslint-disable react/prop-types */
import { getAudienceTargets } from "../utils/categoryImageSelections";

const CategoryImageSelector = ({ categories, images, selections, onChange }) => {
  const targets = getAudienceTargets(categories);
  if (!targets.length) return null;

  const updateSelection = (key, field, value) => {
    onChange((current) => ({
      ...current,
      [key]: { ...(current[key] || {}), [field]: value },
    }));
  };

  const getSelectedImage = (value) => images.find((image) => image.value === value);

  return (
    <div className="space-y-3 rounded-xl border border-sky-200 bg-sky-50/60 p-3">
      <div>
        <p className="text-xs font-bold text-slate-900">Shop-specific cover &amp; hover photos</p>
        <p className="mt-1 text-[10px] text-slate-600">
          Choose model photos for each selected Men/Women shop. Empty choices use the regular gallery.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {targets.map(({ key, label }) => (
          <div key={key} className="space-y-2 rounded-lg border border-slate-200 bg-white p-3">
            <p className="text-xs font-bold text-slate-800">{label}</p>
            {["cover", "hover"].map((field) => {
              const value = selections?.[key]?.[field] || "";
              const selectedImage = getSelectedImage(value);
              const isSavedImageOutsideGallery = Boolean(value && !selectedImage);
              return (
                <label key={field} className="block text-[10px] font-semibold text-slate-600">
                  {field === "cover" ? "Cover photo" : "Hover photo"}
                  <select
                    value={value}
                    onChange={(event) => updateSelection(key, field, event.target.value)}
                    className="mt-1 h-9 w-full rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800"
                  >
                    <option value="">Use regular gallery</option>
                    {isSavedImageOutsideGallery && (
                      <option value={value}>Current saved photo (not in gallery)</option>
                    )}
                    {images.map((image, index) => (
                      <option key={`${image.value}-${index}`} value={image.value}>
                        {image.label || `Gallery photo ${index + 1}`}
                      </option>
                    ))}
                  </select>
                  {(selectedImage || isSavedImageOutsideGallery) && (
                    <img
                      src={selectedImage?.url || value}
                      alt={`${label} ${field} preview`}
                      className="mt-2 h-20 w-16 rounded border border-slate-200 object-cover"
                    />
                  )}
                </label>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
};

export default CategoryImageSelector;
