/* eslint-disable react/prop-types */
/* eslint-disable no-unused-vars */
import React, { useCallback, useState, useEffect, useRef } from "react";
import { assets } from "../assets/assets";
import axios from "axios";
import { backendUrl } from "../App";
import { toast } from "react-toastify";
import {
  Sparkles,
  Camera,
  Layers,
  DollarSign,
  Tag,
  Palette,
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  HelpCircle,
  Sliders,
  Eye,
  Trash2,
} from "lucide-react";
import StructuredDescriptionEditor from "../components/StructuredDescriptionEditor";
import CategoryImageSelector from "../components/CategoryImageSelector";
import { buildCategoryImagePayload } from "../utils/categoryImageSelections";
import { getSizeChartValidationError, transliterateText } from "../utils/transliteration";

const Add = ({ token }) => {
  const sizeOptions = ["XS", "S", "M", "L", "XL", "XXL", "3XL", "Free Size"];
  // Gallery images (up to 8 gallery images supported)
  const [image1, setImage1] = useState(false);
  const [image2, setImage2] = useState(false);
  const [image3, setImage3] = useState(false);
  const [image4, setImage4] = useState(false);
  const [image5, setImage5] = useState(false);
  const [image6, setImage6] = useState(false);
  const galleryPreviewUrls = useRef({});

  // Featured image selection state: index of the gallery image selected as Cover
  const [featuredGalleryIndex, setFeaturedGalleryIndex] = useState(0);
  const [categoryImageSelections, setCategoryImageSelections] = useState({});

  const [name, setName] = useState("");
  const [nepaliName, setNepaliName] = useState("");
  const [isTransliteratingName, setIsTransliteratingName] = useState(false);

  // Structured Description
  const [descriptionSections, setDescriptionSections] = useState({
    about: { blocks: [] },
    fabricCare: { blocks: [] },
    sizeChart: null,
  });

  const [price, setPrice] = useState("");
  const [discount, setDiscount] = useState("");
  const [lowStockThreshold, setLowStockThreshold] = useState("5");
  const [lowStockAlert, setLowStockAlert] = useState(false);
  const [selectedCategories, setSelectedCategories] = useState(["Men"]);
  const [subCategory, setSubCategory] = useState("Topwear");
  const [tier, setTier] = useState("");
  const [prosText, setProsText] = useState("");
  const [consText, setConsText] = useState("");
  const [returnExchangeWindowDays, setReturnExchangeWindowDays] = useState("7");
  const [bestseller, setBestSeller] = useState(false);
  const [newInStore, setNewInStore] = useState(false);
  const [showInNavigation, setShowInNavigation] = useState(false);
  const [isUnisex, setIsUnisex] = useState(false);

  // Variety builder state
  const [variants, setVariants] = useState([]); // [{ size, color, quantity: 0 }]
  const [colorImageFiles, setColorImageFiles] = useState({}); // { normalizedColor: { color, file, preview } }
  const [selectedMatrixSizes, setSelectedMatrixSizes] = useState([]);
  const [selectedMatrixColors, setSelectedMatrixColors] = useState([]);
  const [customMatrixColor, setCustomMatrixColor] = useState("");
  const [published, setPublished] = useState(true);

  const [customCategory, setCustomCategory] = useState("");
  const [customSubCategory, setCustomSubCategory] = useState("");
  const [isAddingNewCategory, setIsAddingNewCategory] = useState(false);
  const [isCustomSubCategory, setIsCustomSubCategory] = useState(false);
  const isCustomSubCategoryRef = useRef(false);

  const [categoriesList, setCategoriesList] = useState([]);
  const [subCategoriesList, setSubCategoriesList] = useState([]);
  const [colorsList, setColorsList] = useState([]);
  const [storefrontCollections, setStorefrontCollections] = useState([]);
  const [selectedCollectionIds, setSelectedCollectionIds] = useState([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);

  useEffect(() => () => {
    Object.values(galleryPreviewUrls.current).forEach((url) => URL.revokeObjectURL(url));
  }, []);

  useEffect(() => () => {
    Object.values(colorImageFiles).forEach(({ preview }) => {
      if (preview) URL.revokeObjectURL(preview);
    });
  }, [colorImageFiles]);

  const setCustomSubCategoryMode = (isCustom) => {
    isCustomSubCategoryRef.current = isCustom;
    setIsCustomSubCategory(isCustom);
  };

  const fetchOptions = useCallback(async () => {
    try {
      const [catRes, subRes, colRes] = await Promise.all([
        axios.get(backendUrl + "/api/category/list"),
        axios.get(backendUrl + "/api/subcategory/list"),
        axios.get(backendUrl + "/api/color/list"),
      ]);
      if (catRes.data.success && catRes.data.categories.length > 0) {
        setCategoriesList(catRes.data.categories);
        setSelectedCategories((prev) => (prev.length > 0 ? prev : [catRes.data.categories[0].name]));
      }
      if (subRes.data.success && subRes.data.subCategories.length > 0) {
        setSubCategoriesList(subRes.data.subCategories);
        if (!isCustomSubCategoryRef.current) {
          setSubCategory(subRes.data.subCategories[0].name);
        }
      }
      if (colRes.data.success && colRes.data.colors.length > 0) {
        setColorsList(colRes.data.colors);
      }
    } catch (err) {
      console.log(err);
    }
  }, []);

  useEffect(() => {
    fetchOptions();
  }, [fetchOptions]);

  useEffect(() => {
    let active = true;
    axios.get(backendUrl + "/api/storefront-collections/admin", { headers: { token } })
      .then((response) => {
        if (!response.data.success) throw new Error(response.data.message || "Unable to load storefront collections.");
        if (active) setStorefrontCollections(response.data.collections || []);
      })
      .catch((error) => {
        if (active) toast.error(error.response?.data?.message || "Unable to load storefront collections.");
      });
    return () => {
      active = false;
    };
  }, [token]);

  const toggleCategorySelection = (catName) => {
    setSelectedCategories((prev) => {
      if (prev.includes(catName)) {
        if (prev.length === 1) {
          toast.warning("Please keep at least 1 category selected.");
          return prev;
        }
        return prev.filter((c) => c !== catName);
      } else {
        return [...prev, catName];
      }
    });
  };

  const handleAddNewCategoryInline = async (e) => {
    e.preventDefault();
    const trimmed = customCategory.trim();
    if (!trimmed) return;

    try {
      const res = await axios.post(
        backendUrl + "/api/category/add",
        { name: trimmed },
        { headers: { token } }
      );
      if (res.data.success) {
        toast.success(`Category "${trimmed}" added!`);
        setCategoriesList((prev) =>
          prev.some((c) => c.name.toLowerCase() === trimmed.toLowerCase())
            ? prev
            : [...prev, { id: Date.now().toString(), name: trimmed }]
        );
        setSelectedCategories((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
        setCustomCategory("");
        setIsAddingNewCategory(false);
      } else {
        toast.error(res.data.message || "Failed to add category");
      }
    } catch (err) {
      toast.error(err.message || "Failed to add category");
    }
  };

  // Live transliteration for Product Title
  const handleAutoTransliterateTitle = async () => {
    if (!name.trim()) {
      toast.info("Type a product title in English first.");
      return;
    }
    setIsTransliteratingName(true);
    try {
      const transliterated = await transliterateText(name, token);
      if (transliterated) {
        setNepaliName(transliterated);
        toast.success("Nepali title transliterated!");
      }
    } finally {
      setIsTransliteratingName(false);
    }
  };

  const toggleMatrixSize = (size) => {
    setSelectedMatrixSizes((current) => current.includes(size)
      ? current.filter((value) => value !== size)
      : [...current, size]);
  };

  const toggleMatrixColor = (color) => {
    setSelectedMatrixColors((current) => current.some((value) => value.toLowerCase() === color.toLowerCase())
      ? current.filter((value) => value.toLowerCase() !== color.toLowerCase())
      : [...current, color]);
  };

  const addCustomMatrixColor = () => {
    const color = customMatrixColor.trim();
    if (!color) return;
    if (selectedMatrixColors.some((value) => value.toLowerCase() === color.toLowerCase())) {
      toast.warning("This color is already selected.");
      return;
    }
    setSelectedMatrixColors((current) => [...current, color]);
    setCustomMatrixColor("");
  };

  const toggleMatrixVariant = (size, color) => {
    const exists = variants.some((variant) => (
      variant.size.toLowerCase() === size.toLowerCase() &&
      variant.color.toLowerCase() === color.toLowerCase()
    ));
    if (exists) {
      setVariants((current) => current.filter((variant) => !(
        variant.size.toLowerCase() === size.toLowerCase() &&
        variant.color.toLowerCase() === color.toLowerCase()
      )));
      return;
    }
    setVariants((current) => [...current, {
      size,
      color,
      quantity: 0,
      isFeatured: false,
    }]);
  };

  const addAllMatrixVariants = () => {
    if (!selectedMatrixSizes.length || !selectedMatrixColors.length) return;
    setVariants((current) => {
      const currentKeys = new Set(current.map((variant) => (
        `${variant.size.toLowerCase()}|${variant.color.toLowerCase()}`
      )));
      const additions = [];
      selectedMatrixSizes.forEach((size) => {
        selectedMatrixColors.forEach((color) => {
          const key = `${size.toLowerCase()}|${color.toLowerCase()}`;
          if (currentKeys.has(key)) return;
          currentKeys.add(key);
          additions.push({ size, color, quantity: 0, isFeatured: false });
        });
      });
      return [...current, ...additions];
    });
  };

  const setColorImage = (color, file) => {
    if (!file) return;
    const preview = URL.createObjectURL(file);
    setColorImageFiles((current) => ({
      ...current,
      [color.toLowerCase()]: {
        color,
        file,
        preview,
      },
    }));
  };

  const handleRemoveVariety = (index) => {
    const newVariants = variants.filter((_, i) => i !== index);
    setVariants(newVariants);
  };

  const handleUpdateVarietyStock = (index, qty) => {
    const val = Math.max(0, parseInt(qty, 10) || 0);
    setVariants((prev) =>
      prev.map((v, i) => (i === index ? { ...v, quantity: val } : v))
    );
  };

  const onSubmitHandler = async (e) => {
    e.preventDefault();
    if (isSubmittingRef.current) return;

    if (!name.trim()) {
      toast.error("Please enter a product title.");
      return;
    }

    if (variants.length === 0) {
      toast.error("Add at least one size and color variety before saving the product.");
      return;
    }
    if (variants.some((variant) =>
      typeof variant.size !== "string" ||
      typeof variant.color !== "string" ||
      !variant.size.trim() ||
      !variant.color.trim()
    )) {
      toast.error("Every product variety must include both a size and a color.");
      return;
    }

    // Merchandising Rule 1: Compulsory at least one gallery image
    const galleryFiles = [image1, image2, image3, image4, image5, image6].filter(Boolean);
    if (galleryFiles.length === 0) {
      toast.error("At least ONE gallery photo is strictly required as the Cover image.");
      return;
    }

    const numPrice = Number(price);
    if (isNaN(numPrice) || numPrice <= 0) {
      toast.error("Please enter a valid positive selling price.");
      return;
    }

    if (discount !== "" && discount !== null && discount !== undefined) {
      const numDiscount = Number(discount);
      if (isNaN(numDiscount) || numDiscount < 0 || numDiscount > 100) {
        toast.error("Discount percentage must be between 0% and 100%.");
        return;
      }
    }

    if (selectedCategories.length === 0) {
      toast.error("Please select at least one category for the product.");
      return;
    }

    const sizeChartError = getSizeChartValidationError(descriptionSections.sizeChart);
    if (sizeChartError) {
      toast.error(sizeChartError);
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      let finalSubCategory = subCategory;
      if (isCustomSubCategory && customSubCategory.trim()) {
        finalSubCategory = customSubCategory.trim();
        await axios
          .post(
            backendUrl + "/api/subcategory/add",
            { name: finalSubCategory },
            { headers: { token } }
          )
          .catch(() => {});
      }

      // Serialize structured description
      const serializedDescription = JSON.stringify({
        about: descriptionSections.about,
        fabricCare: descriptionSections.fabricCare,
        sizeChart: descriptionSections.sizeChart,
      });

      const formData = new FormData();
      formData.append("name", name);
      formData.append("nepaliName", nepaliName);
      formData.append("description", serializedDescription);
      formData.append("price", price);
      formData.append("discount", discount);
      formData.append("category", JSON.stringify(selectedCategories));
      formData.append("subCategory", finalSubCategory);
      formData.append("tier", tier);
      formData.append("pros", JSON.stringify(prosText.split(/\r?\n/).map((point) => point.trim()).filter(Boolean)));
      formData.append("cons", JSON.stringify(consText.split(/\r?\n/).map((point) => point.trim()).filter(Boolean)));
      formData.append("returnExchangeWindowDays", returnExchangeWindowDays);
      formData.append("bestseller", bestseller);
      formData.append("newInStore", newInStore);
      formData.append("showInNavigation", showInNavigation);
      formData.append("isUnisex", isUnisex);
      formData.append("collectionIds", JSON.stringify(selectedCollectionIds));

      const computedStockQuantity = variants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);
      formData.append("stockQuantity", computedStockQuantity);
      formData.append("lowStockThreshold", lowStockThreshold || 5);
      formData.append("lowStockAlert", lowStockAlert);

      const allSizes = [...new Set(variants.map((v) => v.size))];
      const allColors = [...new Set(variants.map((v) => v.color))];
      formData.append("sizes", JSON.stringify(allSizes));
      formData.append("colors", JSON.stringify(allColors));

      // Build serialized variants array
      const variantsMetadata = variants.map((v) => ({
        size: v.size,
        color: v.color,
        quantity: Number(v.quantity) || 0,
        isFeatured: false,
      }));
      formData.append("variants", JSON.stringify(variantsMetadata));

      // Color Images
      const variantColorKeys = new Set(variants.map((variant) => variant.color.trim().toLowerCase()));
      const activeColorImages = Object.values(colorImageFiles)
        .filter((entry) => variantColorKeys.has(entry.color.trim().toLowerCase()));
      const colorImagesMetadata = activeColorImages.map((entry, index) => ({
        color: entry.color,
        fileIndex: index,
      }));
      formData.append("colorImages", JSON.stringify(colorImagesMetadata));
      activeColorImages.forEach((entry, index) => {
        formData.append(`colorImage_${index}`, entry.file);
      });

      formData.append("published", published);
      formData.append(
        "categoryImages",
        JSON.stringify(buildCategoryImagePayload(selectedCategories, categoryImageSelections))
      );

      // Merchandising Rules: Cover is strictly from gallery
      formData.append("featuredType", "gallery");
      formData.append("featuredIndex", featuredGalleryIndex);

      // Gallery Images
      if (image1) formData.append("image1", image1);
      if (image2) formData.append("image2", image2);
      if (image3) formData.append("image3", image3);
      if (image4) formData.append("image4", image4);
      if (image5) formData.append("image5", image5);
      if (image6) formData.append("image6", image6);

      const response = await axios.post(backendUrl + "/api/product/add", formData, {
        headers: { token },
      });

      if (response.data.success) {
        toast.success(response.data.message || "Product & Varieties Added Successfully!");
        setName("");
        setNepaliName("");
        setDescriptionSections({ about: { blocks: [] }, fabricCare: { blocks: [] }, sizeChart: null });
        setImage1(false);
        setImage2(false);
        setImage3(false);
        setImage4(false);
        setImage5(false);
        setImage6(false);
        setPrice("");
        setDiscount("");
        setLowStockThreshold("5");
        setLowStockAlert(false);
        setBestSeller(false);
        setNewInStore(false);
        setShowInNavigation(false);
        setIsUnisex(false);
        setSelectedCollectionIds([]);
        setVariants([]);
        setColorImageFiles({});
        setSelectedMatrixSizes([]);
        setSelectedMatrixColors([]);
        setCustomMatrixColor("");
        setFeaturedGalleryIndex(0);
        setSelectedCategories(categoriesList.length > 0 ? [categoriesList[0].name] : ["Men"]);
        setCustomCategory("");
        setCustomSubCategory("");
        setIsAddingNewCategory(false);
        setCustomSubCategoryMode(false);
        fetchOptions();
      } else {
        toast.error(response.data.message);
      }
    } catch (error) {
      console.log(error);
      toast.error(error.response?.data?.message || error.message);
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const galleryInputs = [
    { img: image1, setImg: setImage1, id: "image1", idx: 0 },
    { img: image2, setImg: setImage2, id: "image2", idx: 1 },
    { img: image3, setImg: setImage3, id: "image3", idx: 2 },
    { img: image4, setImg: setImage4, id: "image4", idx: 3 },
    { img: image5, setImg: setImage5, id: "image5", idx: 4 },
    { img: image6, setImg: setImage6, id: "image6", idx: 5 },
  ];

  return (
    <form onSubmit={onSubmitHandler} className="flex w-full max-w-6xl flex-col items-start gap-6 pb-16">
      {/* Header */}
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <span className="w-2.5 h-6 bg-slate-900 rounded-full"></span>
          <h1 className="font-display text-xl font-bold text-ink-primary">Add New Garment &amp; Merchandising</h1>
        </div>
        <p className="text-xs text-slate-500">
          Enforce visual standards, structured textile details, and unisex storefront discovery.
        </p>
      </div>

      {/* --- SECTION 1: GALLERY & COVER MERCHANDISING RULES --- */}
      <div className="w-full bg-white p-5 rounded-3xl border border-slate-200 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 pb-3">
          <div>
            <div className="flex items-center gap-2">
              <Camera className="w-4 h-4 text-indigo-600" />
              <h3 className="text-sm font-bold text-slate-900">Product Showcase Gallery</h3>
              <span className="text-[10px] bg-amber-100 text-amber-900 font-extrabold px-2 py-0.5 rounded-md">
                1 Cover Image Required *
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Upload high-resolution photography. Click &quot;Set as Cover&quot; to choose the hero storefront display photo.
            </p>
          </div>

          <div className="flex items-center gap-1.5 text-[11px] text-slate-600 bg-slate-50 px-3 py-1.5 rounded-xl border border-slate-200">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
            <span>MIME &amp; Magic-Byte Protected</span>
          </div>
        </div>

        {/* Gallery Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-3">
          {galleryInputs.map(({ img, setImg, id, idx }) => {
            const isFeatured = featuredGalleryIndex === idx && img;

            return (
              <div
                key={id}
                className={`relative flex flex-col items-center gap-2 p-2 rounded-2xl border transition-all ${
                  isFeatured
                    ? "bg-amber-50/70 border-amber-400 ring-2 ring-amber-400/30"
                    : "bg-slate-50 border-slate-200 hover:border-slate-300"
                }`}
              >
                <label
                  htmlFor={id}
                  className="relative cursor-pointer w-full aspect-square flex items-center justify-center bg-white rounded-xl border border-dashed border-slate-300 hover:border-slate-500 overflow-hidden group"
                >
                  <img
                    className="w-full h-full object-cover"
                    src={!img ? assets.upload_area : galleryPreviewUrls.current[id]}
                    alt={`Upload slot ${idx + 1}`}
                  />
                  <input
                    onChange={(e) => {
                      if (e.target.files[0]) {
                        if (galleryPreviewUrls.current[id]) {
                          URL.revokeObjectURL(galleryPreviewUrls.current[id]);
                        }
                        galleryPreviewUrls.current[id] = URL.createObjectURL(e.target.files[0]);
                        setImg(e.target.files[0]);
                        // If this is the first image uploaded, auto-set as cover
                        if (!image1 && idx === 0) {
                          setFeaturedGalleryIndex(0);
                        }
                      }
                    }}
                    type="file"
                    id={id}
                    accept="image/jpeg,.jfif,image/png,image/webp,image/avif,.avif"
                    hidden
                  />
                  {img && (
                    <span className="absolute inset-0 bg-black/40 text-white text-[10px] font-bold opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity">
                      Replace
                    </span>
                  )}
                </label>

                {img ? (
                  <button
                    type="button"
                    onClick={() => setFeaturedGalleryIndex(idx)}
                    className={`w-full py-1 px-1.5 rounded-lg text-[10px] font-extrabold cursor-pointer transition-all border ${
                      isFeatured
                        ? "bg-amber-400 text-slate-900 border-amber-500 shadow-xs"
                        : "bg-white text-slate-600 border-slate-200 hover:bg-slate-100"
                    }`}
                  >
                    {isFeatured ? "★ COVER IMAGE" : "Set as Cover"}
                  </button>
                ) : (
                  <span className="text-[10px] text-slate-400 font-medium">
                    Slot {idx + 1} {idx === 0 ? "(Required)" : ""}
                  </span>
                )}
              </div>
            );
          })}
        </div>

        <CategoryImageSelector
          categories={selectedCategories}
          selections={categoryImageSelections}
          onChange={setCategoryImageSelections}
          images={galleryInputs
            .filter(({ img }) => img)
            .map(({ img, id, idx }) => ({
              value: `upload:${id}`,
              url: galleryPreviewUrls.current[id],
              label: `Gallery photo ${idx + 1}`,
            }))}
        />

        <div className="bg-amber-50/60 border border-amber-200/80 rounded-2xl p-3 flex items-start gap-2.5">
          <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <p className="text-[11px] text-amber-900 leading-relaxed">
            <strong>Merchandising Rule:</strong> The Cover Image is strictly chosen from the main gallery slots above. Color-option images in the variety builder cannot override the cover image.
          </p>
        </div>
      </div>

      {/* --- SECTION 2: BASIC DETAILS & AUTO-TRANSLITERATION --- */}
      <div className="w-full bg-white p-5 rounded-3xl border border-slate-200 shadow-xs space-y-4">
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <Tag className="w-4 h-4 text-indigo-600" />
          <h3 className="text-sm font-bold text-slate-900">Garment Identity &amp; Translation</h3>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Product Title (English) *
            </label>
            <input
              onChange={(e) => setName(e.target.value)}
              value={name}
              className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold focus:outline-none focus:border-slate-900 focus:bg-white transition-all"
              type="text"
              placeholder="e.g. Classic Organic Cotton Hoodie"
              required
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-bold text-slate-700">
                Product Title (Nepali Unicode)
              </label>
              <button
                type="button"
                disabled={isTransliteratingName || !name.trim()}
                onClick={handleAutoTransliterateTitle}
                className="flex items-center gap-1 text-[10px] font-bold text-indigo-600 hover:text-indigo-800 disabled:opacity-40 cursor-pointer"
              >
                <Sparkles className="w-3 h-3" />
                <span>{isTransliteratingName ? "Translating..." : "Auto-Transliterate"}</span>
              </button>
            </div>
            <input
              onChange={(e) => setNepaliName(e.target.value)}
              value={nepaliName}
              className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold focus:outline-none focus:border-slate-900 focus:bg-white transition-all"
              type="text"
              placeholder="जस्तै: क्लासिक अर्गानिक कटन हुडी"
            />
          </div>
        </div>

        {/* Structured Description Component */}
        <StructuredDescriptionEditor
          values={descriptionSections}
          onChange={setDescriptionSections}
          token={token}
          prosText={prosText}
          consText={consText}
          onProsTextChange={setProsText}
          onConsTextChange={setConsText}
        />

        <div className="w-full rounded-3xl border border-slate-200 bg-white p-5 shadow-xs">
          <div className="mb-4 border-b border-slate-100 pb-3">
            <h3 className="text-sm font-bold text-slate-900">Garment Tier</h3>
            <p className="mt-1 text-[11px] text-slate-500">
              Tier is a product classification used when comparing garments.
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block text-xs font-bold text-slate-700">
              Product tier *
              <select
                required
                value={tier}
                onChange={(event) => setTier(event.target.value)}
                className="mt-1.5 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs font-semibold"
              >
                <option value="">Select tier</option>
                <option value="S">S tier</option>
                <option value="A">A tier</option>
                <option value="B">B tier</option>
              </select>
            </label>
            <label className="block text-xs font-bold text-slate-700">
              Return &amp; exchange window (days)
              <input
                required
                type="number"
                min="0"
                max="365"
                step="1"
                value={returnExchangeWindowDays}
                onChange={(event) => setReturnExchangeWindowDays(event.target.value)}
                className="mt-1.5 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs font-semibold"
              />
              <span className="mt-1 block text-[10px] font-normal leading-4 text-slate-500">
                Starts at confirmed delivery. Enter whole days (30 is about one month); 0 disables customer requests.
              </span>
            </label>
          </div>
        </div>
      </div>

      {/* --- SECTION 3: CATEGORIES, UNISEX & STOREFRONT FLAGS --- */}
      <div className="w-full bg-white p-5 rounded-3xl border border-slate-200 shadow-xs space-y-4">
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <Layers className="w-4 h-4 text-indigo-600" />
          <h3 className="text-sm font-bold text-slate-900">Categorization &amp; Storefront Discovery</h3>
        </div>

        {/* Categories Selector */}
        <div className="p-4 bg-slate-50 border border-slate-200 rounded-2xl space-y-2">
          <div className="flex items-center justify-between">
            <label className="font-bold text-slate-800 text-xs">
              Target Audience Categories (Select 1 or more) *
            </label>
            <span className="text-[10px] text-indigo-700 font-bold bg-indigo-50 px-2.5 py-0.5 rounded-full border border-indigo-100">
              {selectedCategories.length} selected
            </span>
          </div>

          <div className="flex flex-wrap gap-2 pt-1">
            {categoriesList.map((item) => {
              const isSelected = selectedCategories.includes(item.name);
              return (
                <button
                  key={item.id || item.name}
                  type="button"
                  onClick={() => toggleCategorySelection(item.name)}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                    isSelected
                      ? "bg-slate-900 text-white border-slate-900 shadow-xs scale-[1.02]"
                      : "bg-white text-slate-700 border-slate-200 hover:bg-slate-100"
                  }`}
                >
                  <span>{isSelected ? "✓" : "+"}</span>
                  <span>{item.name}</span>
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => setIsAddingNewCategory(!isAddingNewCategory)}
              className="px-3 py-1.5 rounded-xl text-xs font-bold border border-dashed border-indigo-400 text-indigo-700 bg-indigo-50/50 hover:bg-indigo-50 cursor-pointer"
            >
              {isAddingNewCategory ? "✕ Cancel" : "+ New Category..."}
            </button>
          </div>

          {isAddingNewCategory && (
            <div className="mt-2 flex gap-2">
              <input
                type="text"
                placeholder="Type new category name"
                value={customCategory}
                onChange={(e) => setCustomCategory(e.target.value)}
                className="border border-slate-300 px-3 py-1.5 flex-1 rounded-xl text-xs bg-white focus:outline-none"
              />
              <button
                type="button"
                onClick={handleAddNewCategoryInline}
                className="px-3.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold cursor-pointer"
              >
                Add Category
              </button>
            </div>
          )}
        </div>

        {/* Subcategory & Unisex Toggle */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Subcategory / Garment Type *
            </label>
            <select
              value={isCustomSubCategory ? "ADD_NEW" : subCategory}
              onChange={(e) => {
                if (e.target.value === "ADD_NEW") {
                  setCustomSubCategoryMode(true);
                } else {
                  setCustomSubCategoryMode(false);
                  setSubCategory(e.target.value);
                }
              }}
              className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold focus:outline-none focus:bg-white"
            >
              {subCategoriesList.map((item) => (
                <option key={item.id} value={item.name}>
                  {item.name}
                </option>
              ))}
              <option value="ADD_NEW">+ Add New SubCategory...</option>
            </select>
            {isCustomSubCategory && (
              <input
                type="text"
                placeholder="Type new subcategory name"
                value={customSubCategory}
                onChange={(e) => setCustomSubCategory(e.target.value)}
                className="mt-2 border border-slate-300 px-3 py-2 w-full rounded-xl text-xs bg-white"
                required
              />
            )}
          </div>

          {/* Unisex Flag Card */}
          <div className="p-3.5 bg-indigo-50/50 border border-indigo-100 rounded-2xl flex items-center justify-between gap-3">
            <div>
              <span className="text-xs font-bold text-slate-900 block">Unisex Garment</span>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Renders the Unisex badge &amp; displays in universal search.
              </p>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input
                type="checkbox"
                checked={isUnisex}
                onChange={(e) => setIsUnisex(e.target.checked)}
                className="sr-only peer"
              />
              <div className="w-11 h-6 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-indigo-600"></div>
            </label>
          </div>
        </div>

        {/* Discovery Flags */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
          <label className="flex items-center gap-2 p-3 rounded-xl border border-slate-200 bg-slate-50 cursor-pointer hover:bg-slate-100 transition-all">
            <input
              type="checkbox"
              checked={bestseller}
              onChange={(e) => setBestSeller(e.target.checked)}
              className="w-4 h-4 accent-amber-500 rounded"
            />
            <span className="text-xs font-bold text-slate-800">⭐ Best Seller Badge</span>
          </label>

          <label className="flex items-center gap-2 p-3 rounded-xl border border-slate-200 bg-slate-50 cursor-pointer hover:bg-slate-100 transition-all">
            <input
              type="checkbox"
              checked={newInStore}
              onChange={(e) => setNewInStore(e.target.checked)}
              className="w-4 h-4 accent-indigo-600 rounded"
            />
            <span className="text-xs font-bold text-slate-800">✨ New In Store</span>
          </label>

          <label className="flex items-center gap-2 p-3 rounded-xl border border-slate-200 bg-slate-50 cursor-pointer hover:bg-slate-100 transition-all">
            <input
              type="checkbox"
              checked={showInNavigation}
              onChange={(e) => setShowInNavigation(e.target.checked)}
              className="w-4 h-4 accent-slate-900 rounded"
            />
            <span className="text-xs font-bold text-slate-800">🧭 Highlight in Nav</span>
          </label>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
          <div className="mb-3">
            <h4 className="text-xs font-bold text-slate-900">Storefront Collections</h4>
            <p className="mt-1 text-[11px] text-slate-500">
              Assign this product to collaboration, handmade, or curated collections without changing its category or stock.
            </p>
          </div>
          {storefrontCollections.length ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {storefrontCollections.map((collection) => (
                <label key={collection.id} className="flex cursor-pointer items-start gap-2 rounded-xl border border-slate-200 bg-white p-3">
                  <input
                    type="checkbox"
                    checked={selectedCollectionIds.includes(collection.id)}
                    onChange={(event) => setSelectedCollectionIds((current) => (
                      event.target.checked
                        ? [...current, collection.id]
                        : current.filter((id) => id !== collection.id)
                    ))}
                    className="mt-0.5 h-4 w-4 accent-indigo-600"
                  />
                  <span>
                    <span className="block text-xs font-semibold text-slate-800">{collection.name}</span>
                    <span className="mt-0.5 block text-[10px] uppercase tracking-wide text-slate-500">
                      {collection.type} · {collection.isPublished ? "Published" : "Draft"}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-500">No collections yet. Create one in Catalog &amp; Merchandising.</p>
          )}
        </div>
      </div>

      {/* --- SECTION 4: PRICING & STOCK CONTROLS --- */}
      <div className="w-full bg-white p-5 rounded-3xl border border-slate-200 shadow-xs space-y-4">
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <DollarSign className="w-4 h-4 text-indigo-600" />
          <h3 className="text-sm font-bold text-slate-900">Commercial Pricing &amp; Stock Guard</h3>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Retail Selling Price (Rs) *
            </label>
            <input
              onChange={(e) => setPrice(e.target.value)}
              value={price}
              className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold focus:outline-none focus:border-slate-900 focus:bg-white"
              type="number"
              placeholder="e.g. 1500"
              min="0.01"
              step="any"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">Discount (%)</label>
            <input
              onChange={(e) => setDiscount(e.target.value)}
              value={discount}
              className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold focus:outline-none focus:border-slate-900 focus:bg-white"
              type="number"
              placeholder="0"
              min="0"
              max="100"
              step="any"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Low Stock Alert Threshold
            </label>
            <input
              onChange={(e) => setLowStockThreshold(e.target.value)}
              value={lowStockThreshold}
              className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold focus:outline-none focus:border-slate-900 focus:bg-white"
              type="number"
              placeholder="5"
              min="0"
            />
            <label className="mt-3 flex cursor-pointer items-start gap-2 rounded-xl border border-amber-200 bg-amber-50/70 p-3">
              <input
                type="checkbox"
                checked={lowStockAlert}
                onChange={(e) => setLowStockAlert(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-amber-600"
              />
              <span>
                <span className="block text-xs font-bold text-slate-800">Show Low Stock Alert</span>
                <span className="mt-0.5 block text-[10px] leading-4 text-slate-600">
                  Storefront display only; does not change quantity. Out of stock takes priority.
                </span>
              </span>
            </label>
          </div>
        </div>
      </div>

      {/* --- SECTION 5: VARIETIES & COLOR-SPECIFIC PHOTOS --- */}
      <div className="w-full bg-white p-5 rounded-3xl border border-slate-200 shadow-xs space-y-4">
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <Palette className="w-4 h-4 text-indigo-600" />
          <div>
            <h3 className="text-sm font-bold text-slate-900">Garment Varieties &amp; Color Swatches</h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Upload one photo per color. Color photos are grouped with variants and never replace the Cover image.
            </p>
          </div>
        </div>

        <div className="grid gap-4 rounded-2xl border border-slate-200 bg-slate-50 p-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <fieldset className="space-y-3">
            <legend className="text-xs font-bold uppercase tracking-wider text-slate-800">1. Choose sizes</legend>
            <div className="flex flex-wrap gap-2">
              {sizeOptions.map((size) => (
                <label key={size} className={`cursor-pointer rounded-lg border px-3 py-2 text-xs font-semibold transition ${selectedMatrixSizes.includes(size) ? "border-indigo-700 bg-indigo-50 text-indigo-800" : "border-slate-200 bg-white text-slate-600 hover:border-slate-400"}`}>
                  <input
                    type="checkbox"
                    checked={selectedMatrixSizes.includes(size)}
                    onChange={() => toggleMatrixSize(size)}
                    className="sr-only"
                  />
                  {size}
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="space-y-3">
            <legend className="text-xs font-bold uppercase tracking-wider text-slate-800">2. Choose colors</legend>
            {colorsList.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {colorsList.map((color) => (
                  <label key={color.id} className={`cursor-pointer rounded-lg border px-3 py-2 text-xs font-semibold transition ${selectedMatrixColors.some((selected) => selected.toLowerCase() === color.name.toLowerCase()) ? "border-indigo-700 bg-indigo-50 text-indigo-800" : "border-slate-200 bg-white text-slate-600 hover:border-slate-400"}`}>
                    <input
                      type="checkbox"
                      checked={selectedMatrixColors.some((selected) => selected.toLowerCase() === color.name.toLowerCase())}
                      onChange={() => toggleMatrixColor(color.name)}
                      className="sr-only"
                    />
                    {color.name}
                  </label>
                ))}
              </div>
            ) : (
              <div className="flex gap-2">
                <input
                  type="text"
                  value={customMatrixColor}
                  onChange={(event) => setCustomMatrixColor(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addCustomMatrixColor();
                    }
                  }}
                  placeholder="Enter a color, e.g. Navy Blue"
                  className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs"
                />
                <button type="button" onClick={addCustomMatrixColor} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100">
                  Add color
                </button>
              </div>
            )}
            {selectedMatrixColors.length > 0 && (
              <p className="text-[11px] text-slate-500">{selectedMatrixColors.length} color{selectedMatrixColors.length === 1 ? "" : "s"} selected</p>
            )}
          </fieldset>
        </div>

        {selectedMatrixSizes.length > 0 && selectedMatrixColors.length > 0 ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-slate-600">Choose individual cells or add every size/color combination at once.</p>
              <button type="button" onClick={addAllMatrixVariants} className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800">
                Add all {selectedMatrixSizes.length * selectedMatrixColors.length} combinations
              </button>
            </div>
            <div className="overflow-x-auto rounded-xl border border-slate-200">
              <table className="w-full min-w-[560px] text-left text-xs">
                <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                  <tr>
                    <th scope="col" className="px-4 py-3">Size / color</th>
                    {selectedMatrixColors.map((color) => <th scope="col" key={color} className="px-4 py-3">{color}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {selectedMatrixSizes.map((size) => (
                    <tr key={size}>
                      <th scope="row" className="px-4 py-3 font-semibold text-slate-800">{size}</th>
                      {selectedMatrixColors.map((color) => {
                        const isSelected = variants.some((variant) => (
                          variant.size.toLowerCase() === size.toLowerCase() &&
                          variant.color.toLowerCase() === color.toLowerCase()
                        ));
                        return (
                          <td key={`${size}-${color}`} className="px-4 py-3">
                            <label className="inline-flex cursor-pointer items-center gap-2 text-slate-700">
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleMatrixVariant(size, color)}
                                className="h-4 w-4 rounded accent-indigo-700"
                                aria-label={`${isSelected ? "Remove" : "Add"} ${size} / ${color}`}
                              />
                              {isSelected ? "Included" : "Add variant"}
                            </label>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <p className="rounded-xl border border-dashed border-slate-300 bg-white p-5 text-center text-xs text-slate-500">
            Select at least one size and one color to build the variant matrix.
          </p>
        )}

        {selectedMatrixColors.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-semibold text-slate-700">Optional color photos</p>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {selectedMatrixColors.map((color) => {
                const colorImage = colorImageFiles[color.toLowerCase()];
                return (
                  <label key={color} className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white p-3">
                    {colorImage?.preview ? (
                      <img src={colorImage.preview} alt={`${color} variant`} className="h-10 w-10 rounded-lg border border-slate-200 object-cover" />
                    ) : (
                      <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-slate-100 text-[9px] font-semibold text-slate-500">PHOTO</span>
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-semibold text-slate-800">{color}</span>
                      <input
                        type="file"
                        accept="image/jpeg,.jfif,image/png,image/webp,image/avif,.avif"
                        onChange={(event) => setColorImage(color, event.target.files?.[0] || null)}
                        className="mt-1 block w-full text-[10px] text-slate-500"
                      />
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        <p className="rounded-lg bg-indigo-50 px-3 py-2 text-[11px] text-indigo-900">
          {variants.length} variant{variants.length === 1 ? "" : "s"} configured. Variants start at zero stock; receive inventory through the purchase or stock-transfer workflows.
        </p>

        {/* List of Configured Varieties */}
        {variants.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-bold text-slate-700">Configured Varieties ({variants.length})</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-60 overflow-y-auto pr-1">
              {variants.map((v, idx) => {
                const colorKey = v.color.trim().toLowerCase();
                const colorImg = colorImageFiles[colorKey];

                return (
                  <div
                    key={idx}
                    className="p-3 bg-slate-50 rounded-2xl border border-slate-200 flex items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2.5">
                      {colorImg?.preview ? (
                        <img
                          src={colorImg.preview}
                          alt={v.color}
                          className="w-9 h-9 rounded-lg object-cover border border-slate-200"
                        />
                      ) : (
                        <div className="w-9 h-9 rounded-lg bg-slate-200 flex items-center justify-center text-[10px] font-bold text-slate-500">
                          No Pic
                        </div>
                      )}
                      <div>
                        <p className="text-xs font-bold text-slate-900">
                          {v.size} / {v.color}
                        </p>
                        <span className="text-[10px] text-slate-400">Stock managed by Hubs</span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => handleRemoveVariety(idx)}
                      className="p-1.5 text-rose-500 hover:text-rose-700 hover:bg-rose-50 rounded-lg transition-colors cursor-pointer"
                      title="Remove variety"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Submit Button */}
      <div className="w-full flex justify-end gap-3 pt-2">
        <button
          type="submit"
          disabled={isSubmitting}
          className="px-8 py-3.5 bg-slate-900 hover:bg-slate-800 text-white rounded-2xl text-xs font-bold transition-all shadow-md hover:shadow-lg cursor-pointer flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isSubmitting ? (
            <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
          ) : (
            <CheckCircle2 className="w-4 h-4" />
          )}
          <span>{isSubmitting ? "Adding Product..." : "Publish Product with Verified Merchandising"}</span>
        </button>
      </div>
    </form>
  );
};

export default Add;
