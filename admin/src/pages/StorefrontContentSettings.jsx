/* eslint-disable react/prop-types */
import { useEffect, useRef, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { backendUrl } from "../App";

const getAnnouncementMessages = (content) => (
  Array.isArray(content?.announcements)
    ? content.announcements
    : [content?.announcementPrimary, content?.announcementSecondary]
      .filter((message) => typeof message === "string" && message.trim())
);

const StorefrontContentSettings = ({ token }) => {
  const [content, setContent] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploadingTarget, setUploadingTarget] = useState(null);
  const [logoHasChanges, setLogoHasChanges] = useState(false);
  const fileInputs = useRef([]);
  const carouselImageInputs = useRef({});
  const aboutImageInput = useRef(null);
  const lightLogoImageInput = useRef(null);
  const darkLogoImageInput = useRef(null);

  useEffect(() => {
    let mounted = true;
    axios.get(`${backendUrl}/api/storefront-content`)
      .then((response) => {
        if (!response.data?.success) throw new Error(response.data?.message || "Unable to load storefront content.");
        if (mounted) setContent(response.data.content);
      })
      .catch((error) => {
        toast.error(error.response?.data?.message || error.message || "Unable to load storefront content.");
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const updateAnnouncement = (field, value) => {
    setContent((current) => ({ ...current, [field]: value }));
  };

  const updateAnnouncementMessage = (index, value) => {
    setContent((current) => ({
      ...current,
      announcements: getAnnouncementMessages(current).map((message, messageIndex) => (
        messageIndex === index ? value : message
      )),
    }));
  };

  const addAnnouncement = () => {
    setContent((current) => ({
      ...current,
      announcements: [...getAnnouncementMessages(current), ""],
    }));
  };

  const removeAnnouncement = (index) => {
    setContent((current) => ({
      ...current,
      announcements: getAnnouncementMessages(current).filter((_, messageIndex) => messageIndex !== index),
    }));
  };

  const updateBenefit = (index, field, value) => {
    setContent((current) => ({
      ...current,
      benefits: current.benefits.map((benefit, benefitIndex) => (
        benefitIndex === index ? { ...benefit, [field]: value } : benefit
      )),
    }));
  };

  const updateCarouselSlide = (index, field, value) => {
    setContent((current) => ({
      ...current,
      heroCarousel: current.heroCarousel.map((slide, slideIndex) => (
        slideIndex === index ? { ...slide, [field]: value } : slide
      )),
    }));
  };

  const addExploreSlide = () => {
    setContent((current) => {
      const exploreCount = current.heroCarousel.length - 4;
      if (exploreCount >= 4) return current;
      return {
        ...current,
        heroCarousel: [
          ...current.heroCarousel,
          {
            id: `explore-${exploreCount + 1}`,
            custom: true,
            title: "Explore the Shop",
            description: "",
            image: "",
            mobileImage: "",
          },
        ],
      };
    });
  };

  const removeExploreSlide = (index) => {
    setContent((current) => {
      if (index < 4) return current;
      const fixedSlides = current.heroCarousel.slice(0, 4);
      const exploreSlides = current.heroCarousel
        .slice(4)
        .filter((_, slideIndex) => slideIndex !== index - 4)
        .map((slide, slideIndex) => ({ ...slide, id: `explore-${slideIndex + 1}`, custom: true }));
      return { ...current, heroCarousel: [...fixedSlides, ...exploreSlides] };
    });
  };

  const updateAboutPage = (field, value) => {
    setContent((current) => ({
      ...current,
      aboutPage: { ...current.aboutPage, [field]: value },
    }));
  };

  const updateWhyCard = (index, field, value) => {
    setContent((current) => ({
      ...current,
      aboutPage: {
        ...current.aboutPage,
        whyCards: current.aboutPage.whyCards.map((card, cardIndex) => (
          cardIndex === index ? { ...card, [field]: value } : card
        )),
      },
    }));
  };

  const updateTerms = (field, value) => {
    setContent((current) => ({
      ...current,
      termsAndConditions: { ...current.termsAndConditions, [field]: value },
    }));
  };

  const updatePrivacyPolicy = (field, value) => {
    setContent((current) => ({
      ...current,
      privacyPolicy: { ...current.privacyPolicy, [field]: value },
    }));
  };

  const updateTermCondition = (index, field, value) => {
    setContent((current) => ({
      ...current,
      termsAndConditions: {
        ...current.termsAndConditions,
        conditions: current.termsAndConditions.conditions.map((condition, conditionIndex) => (
          conditionIndex === index ? { ...condition, [field]: value } : condition
        )),
      },
    }));
  };

  const reorderTermCondition = (index, offset) => {
    setContent((current) => {
      const conditions = [...current.termsAndConditions.conditions];
      const targetIndex = index + offset;
      if (targetIndex < 0 || targetIndex >= conditions.length) return current;
      [conditions[index], conditions[targetIndex]] = [conditions[targetIndex], conditions[index]];
      return {
        ...current,
        termsAndConditions: { ...current.termsAndConditions, conditions },
      };
    });
  };

  const addTermCondition = () => {
    setContent((current) => ({
      ...current,
      termsAndConditions: {
        ...current.termsAndConditions,
        conditions: [...current.termsAndConditions.conditions, { title: "New condition", description: "" }],
      },
    }));
  };

  const removeTermCondition = (index) => {
    setContent((current) => ({
      ...current,
      termsAndConditions: {
        ...current.termsAndConditions,
        conditions: current.termsAndConditions.conditions.filter((_, conditionIndex) => conditionIndex !== index),
      },
    }));
  };

  const uploadImage = async (file, target, onUploaded) => {
    if (!file) return;
    const formData = new FormData();
    formData.append("image", file);
    setUploadingTarget(target);
    try {
      const response = await axios.post(`${backendUrl}/api/storefront-content/upload-image`, formData, {
        headers: { token, "Content-Type": "multipart/form-data" },
      });
      if (!response.data?.success || !response.data.imageUrl) {
        throw new Error(response.data?.message || "Unable to upload the selected image.");
      }
      onUploaded(response.data.imageUrl);
      toast.success("Storefront image uploaded.");
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to upload the selected image.");
    } finally {
      setUploadingTarget(null);
      if (target === "logo-light") {
        if (lightLogoImageInput.current) lightLogoImageInput.current.value = "";
      } else if (target === "logo-dark") {
        if (darkLogoImageInput.current) darkLogoImageInput.current.value = "";
      } else if (target === "about") {
        if (aboutImageInput.current) aboutImageInput.current.value = "";
      } else if (target.startsWith("carousel-")) {
        const input = carouselImageInputs.current[target];
        if (input) input.value = "";
      } else {
        const index = Number(target.split("-")[1]);
        if (fileInputs.current[index]) fileInputs.current[index].value = "";
      }
    }
  };

  const save = async (event) => {
    event.preventDefault();
    if (!content || saving) return;
    setSaving(true);
    try {
      const response = await axios.put(`${backendUrl}/api/storefront-content`, content, { headers: { token } });
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to save storefront content.");
      setContent(response.data.content);
      setLogoHasChanges(false);
      window.dispatchEvent(new Event("storefront-branding-updated"));
      toast.success("Storefront content saved.");
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to save storefront content.");
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="p-8 text-center text-sm text-slate-500">Loading storefront content...</div>;
  if (!content) return <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">Storefront content could not be loaded. Refresh the page to retry.</div>;

  return (
    <form onSubmit={save} className="mx-auto max-w-5xl space-y-6">
      <header>
        <p className="text-xs font-bold uppercase tracking-[0.16em] text-indigo-600">Platform settings</p>
        <h1 className="mt-1 text-2xl font-black text-slate-950">Storefront content</h1>
        <p className="mt-2 text-sm text-slate-600">Manage storefront content, public Terms &amp; Conditions, and the Privacy Policy used for Google OAuth review.</p>
      </header>

      <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div>
          <h2 className="text-base font-bold text-slate-900">Storefront name</h2>
          <p className="mt-1 text-xs text-slate-500">Used across the customer storefront, Admin, Manufacturer/Distributor, and Marketing Partner portals, plus page titles, sharing metadata, and customer invoices.</p>
        </div>
        <label className="block text-sm font-semibold text-slate-700">
          Company or store name
          <input
            value={content.storeName}
            onChange={(event) => updateAnnouncement("storeName", event.target.value)}
            maxLength={120}
            required
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
          />
        </label>
      </section>

      <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div>
          <h2 className="text-base font-bold text-slate-900">Storefront logos</h2>
          <p className="mt-1 text-xs text-slate-500">Upload separate logos for light and dark customer themes. The storefront header, footer, and browser icon use the matching logo automatically.</p>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          {[
            {
              key: "logoImageLight",
              target: "logo-light",
              label: "Light-theme logo",
              previewClass: "bg-white",
              inputRef: lightLogoImageInput,
            },
            {
              key: "logoImageDark",
              target: "logo-dark",
              label: "Dark-theme logo",
              previewClass: "bg-slate-950",
              inputRef: darkLogoImageInput,
            },
          ].map((logo) => (
            <div key={logo.key} className="rounded-xl border border-slate-200 p-4">
              <p className="text-sm font-bold text-slate-900">{logo.label}</p>
              <div className={`mt-3 flex h-24 items-center justify-center overflow-hidden rounded-lg border border-slate-200 p-3 ${logo.previewClass}`}>
                {content[logo.key]
                  ? <img src={content[logo.key]} alt={`${logo.label} preview`} className="max-h-full max-w-full object-contain" />
                  : <span className={`text-center text-xs ${logo.target === "logo-dark" ? "text-slate-300" : "text-slate-500"}`}>Store name wordmark is currently in use</span>}
              </div>
              <input
                ref={logo.inputRef}
                type="file"
                accept="image/jpeg,.jfif,image/png,image/webp,image/avif,.avif"
                className="sr-only"
                aria-label={`Choose ${logo.label.toLowerCase()} image`}
                onChange={(event) => uploadImage(
                  event.target.files?.[0],
                  logo.target,
                  (imageUrl) => {
                    updateAnnouncement(logo.key, imageUrl);
                    setLogoHasChanges(true);
                  },
                )}
              />
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => logo.inputRef.current?.click()}
                  disabled={uploadingTarget !== null}
                  className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {uploadingTarget === logo.target
                    ? "Uploading..."
                    : content[logo.key]
                      ? "Update logo"
                      : "Upload logo"}
                </button>
                {content[logo.key] && (
                  <button
                    type="button"
                    onClick={() => {
                      updateAnnouncement(logo.key, "");
                      setLogoHasChanges(true);
                    }}
                    className="text-xs font-semibold text-rose-600 hover:text-rose-700"
                  >
                    Use default
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        {logoHasChanges && (
          <button
            type="submit"
            disabled={saving || uploadingTarget !== null}
            className="rounded-lg bg-slate-950 px-3 py-2 text-xs font-bold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? "Saving..." : "Save storefront content"}
          </button>
        )}
        <p className="text-[11px] text-slate-500">JPG, PNG, WebP, or AVIF; up to 10 MB. Save storefront content to publish the changes.</p>
      </section>

      <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">Announcement bar</h2>
            <p className="mt-1 text-xs text-slate-500">Messages appear together in the existing scrolling announcement bar. Each message can contain up to 180 characters.</p>
          </div>
          <button
            type="button"
            onClick={addAnnouncement}
            className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 transition-colors hover:bg-slate-50"
          >
            + Add announcement
          </button>
        </div>
        <div className="space-y-3">
          {getAnnouncementMessages(content).map((message, index) => (
            <div key={`announcement-${index}`} className="flex items-end gap-3">
              <label className="block flex-1 text-sm font-semibold text-slate-700">
                Announcement {index + 1}
                <input
                  value={message}
                  onChange={(event) => updateAnnouncementMessage(index, event.target.value)}
                  maxLength={180}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
                />
              </label>
              <button
                type="button"
                onClick={() => removeAnnouncement(index)}
                aria-label={`Remove announcement ${index + 1}`}
                className="mb-1 rounded-lg px-3 py-2 text-xs font-semibold text-rose-600 hover:bg-rose-50"
              >
                Remove
              </button>
            </div>
          ))}
          {getAnnouncementMessages(content).length === 0 && (
            <p className="text-xs text-slate-500">No announcement messages. Use “Add announcement” to create one.</p>
          )}
        </div>
      </section>

      <section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">Homepage carousel</h2>
            <p className="mt-1 max-w-2xl text-xs text-slate-500">
              The four destination portals are always shown. Add up to four optional Explore Shop slides; only slides added here appear.
              New in Store and Featured Product never display price or discount. Desktop imagery is used at 768px and wider; mobile imagery is optional below 768px.
            </p>
          </div>
          <button
            type="button"
            onClick={addExploreSlide}
            disabled={content.heroCarousel.length >= 8 || uploadingTarget !== null}
            className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Add Explore Shop
          </button>
        </div>
        <div className="grid gap-4 lg:grid-cols-2">
          {content.heroCarousel.map((slide, index) => {
            const fixedPortalLabels = [
              "Shop Men",
              "Shop Women",
              "New in Store",
              "Featured Product",
            ];
            const portalLabel = fixedPortalLabels[index] || `Explore Shop ${index - 3}`;
            const destination = [
              "Men's collection",
              "Women's collection",
              "New arrivals",
              "Featured catalog product",
            ][index] || "Shop all";
            return (
              <article key={slide.id} className="space-y-4 rounded-xl border border-slate-200 p-4">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-sm font-bold text-slate-900">{portalLabel}</h3>
                  <div className="flex items-center gap-3">
                    <span className="text-[11px] font-medium text-slate-500">Links to {destination}</span>
                    {index >= 4 && (
                      <button
                        type="button"
                        onClick={() => removeExploreSlide(index)}
                        disabled={uploadingTarget !== null}
                        className="text-xs font-semibold text-rose-600 hover:text-rose-700 disabled:opacity-50"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  {[
                    {
                      field: "image",
                      label: "Desktop / tablet image",
                      target: `carousel-${index}-desktop`,
                      preview: slide.image,
                      hasCustomImage: Boolean(slide.image),
                      previewFallback: "Using a catalog image until a desktop image is uploaded",
                      clearLabel: "Use catalog image",
                      dimensions: "Recommended: 1920 × 820 px",
                      previewClass: "w-44",
                    },
                    {
                      field: "mobileImage",
                      label: "Mobile image (optional)",
                      target: `carousel-${index}-mobile`,
                      preview: slide.mobileImage || slide.image,
                      hasCustomImage: Boolean(slide.mobileImage),
                      previewFallback: slide.image
                        ? "Uses the desktop image on mobile"
                        : "Uses the catalog image on mobile",
                      clearLabel: "Use desktop image on mobile",
                      dimensions: "Recommended: 1080 × 1440 px",
                      previewClass: "w-20",
                    },
                  ].map((imageOption) => (
                    <div key={imageOption.field} className="space-y-2">
                      <p className="text-xs font-semibold text-slate-700">{imageOption.label}</p>
                      <div className="flex flex-wrap items-center gap-3">
                        <div className={`flex h-28 ${imageOption.previewClass} items-center justify-center overflow-hidden rounded-lg border border-slate-200 bg-slate-50`}>
                          {imageOption.preview
                            ? <img src={imageOption.preview} alt={`${portalLabel} ${imageOption.label.toLowerCase()} preview`} className="h-full w-full object-cover" />
                            : <span className="px-2 text-center text-[10px] text-slate-500">{imageOption.previewFallback}</span>}
                        </div>
                        <div>
                          <input
                            ref={(element) => { carouselImageInputs.current[imageOption.target] = element; }}
                            type="file"
                            accept="image/jpeg,.jfif,image/png,image/webp,image/avif,.avif"
                            className="sr-only"
                            aria-label={`Choose ${imageOption.label.toLowerCase()} for ${portalLabel} carousel slide`}
                            onChange={(event) => uploadImage(
                              event.target.files?.[0],
                              imageOption.target,
                              (imageUrl) => updateCarouselSlide(index, imageOption.field, imageUrl),
                            )}
                          />
                          <button
                            type="button"
                            onClick={() => carouselImageInputs.current[imageOption.target]?.click()}
                            disabled={uploadingTarget !== null}
                            className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                          >
                            {uploadingTarget === imageOption.target
                              ? "Uploading..."
                              : imageOption.hasCustomImage ? "Update image" : "Upload image"}
                          </button>
                          {imageOption.hasCustomImage && (
                            <button
                              type="button"
                              onClick={() => updateCarouselSlide(index, imageOption.field, "")}
                              disabled={uploadingTarget !== null}
                              className="mt-1 block text-left text-xs font-semibold text-rose-600 hover:text-rose-700 disabled:opacity-50"
                            >
                              {imageOption.clearLabel}
                            </button>
                          )}
                        </div>
                      </div>
                      <p className="text-[11px] text-slate-500">{imageOption.dimensions}; JPG, PNG, WebP, or AVIF; up to 10 MB.</p>
                    </div>
                  ))}
                </div>
                <label className="block text-sm font-semibold text-slate-700">
                  Heading
                  <input
                    value={slide.title}
                    onChange={(event) => updateCarouselSlide(index, "title", event.target.value)}
                    maxLength={80}
                    required
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
                  />
                </label>
                <label className="block text-sm font-semibold text-slate-700">
                  Description
                  <textarea
                    value={slide.description}
                    onChange={(event) => updateCarouselSlide(index, "description", event.target.value)}
                    maxLength={240}
                    rows={2}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
                  />
                </label>
              </article>
            );
          })}
        </div>
      </section>

      <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div>
          <h2 className="text-base font-bold text-slate-900">Footer content</h2>
          <p className="mt-1 text-xs text-slate-500">Update the store description and contact details displayed in the footer.</p>
        </div>
        <label className="block text-sm font-semibold text-slate-700">
          Basic description
          <textarea
            value={content.footerDescription}
            onChange={(event) => setContent((current) => ({ ...current, footerDescription: event.target.value }))}
            maxLength={5000}
            rows={5}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
          />
          <span className="mt-1 block text-xs font-normal text-slate-500">Optional. Leave blank to hide the description in the storefront footer.</span>
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block text-sm font-semibold text-slate-700">
            Contact phone
            <input
              type="tel"
              value={content.contactPhone}
              onChange={(event) => setContent((current) => ({ ...current, contactPhone: event.target.value }))}
              maxLength={80}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
            />
          </label>
          <label className="block text-sm font-semibold text-slate-700">
            Contact email
            <input
              type="email"
              value={content.contactEmail}
              onChange={(event) => setContent((current) => ({ ...current, contactEmail: event.target.value }))}
              maxLength={254}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
            />
          </label>
        </div>
      </section>

      <section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div>
          <h2 className="text-base font-bold text-slate-900">About page</h2>
          <p className="mt-1 text-xs text-slate-500">Control the image, headings, paragraphs, mission, and Why Choose Us cards shown on the About page.</p>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex h-24 w-32 items-center justify-center overflow-hidden rounded-xl border border-slate-200 bg-slate-50">
            {content.aboutPage.image
              ? <img src={content.aboutPage.image} alt="" className="h-full w-full object-cover" />
              : <span className="text-xs text-slate-400">Default About image</span>}
          </div>
          <div>
            <input
              ref={aboutImageInput}
              type="file"
              accept="image/jpeg,.jfif,image/png,image/webp,image/avif,.avif"
              className="sr-only"
              aria-label="Choose About page image"
              onChange={(event) => uploadImage(
                event.target.files?.[0],
                "about",
                (imageUrl) => updateAboutPage("image", imageUrl),
              )}
            />
            <button
              type="button"
              onClick={() => aboutImageInput.current?.click()}
              disabled={uploadingTarget !== null}
              className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {uploadingTarget === "about" ? "Uploading..." : "Select About image"}
            </button>
            {content.aboutPage.image && (
              <button
                type="button"
                onClick={() => updateAboutPage("image", "")}
                className="ml-2 text-xs font-semibold text-rose-600 hover:text-rose-700"
              >
                Use default
              </button>
            )}
            <p className="mt-1 text-[11px] text-slate-500">JPG, PNG, WebP, or AVIF; up to 10 MB.</p>
          </div>
        </div>
        <label className="block text-sm font-semibold text-slate-700">
          About heading
          <input
            value={content.aboutPage.title}
            onChange={(event) => updateAboutPage("title", event.target.value)}
            maxLength={100}
            required
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
          />
        </label>
        <label className="block text-sm font-semibold text-slate-700">
          About description
          <textarea
            value={content.aboutPage.description}
            onChange={(event) => updateAboutPage("description", event.target.value)}
            maxLength={10000}
            rows={8}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
          />
          <span className="mt-1 block text-xs font-normal text-slate-500">Use a blank line between paragraphs. Line breaks and whitespace are preserved on the page.</span>
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block text-sm font-semibold text-slate-700">
            Mission heading
            <input
              value={content.aboutPage.missionTitle}
              onChange={(event) => updateAboutPage("missionTitle", event.target.value)}
              maxLength={100}
              required
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
            />
          </label>
          <label className="block text-sm font-semibold text-slate-700">
            Why Choose Us heading
            <input
              value={content.aboutPage.whyTitle}
              onChange={(event) => updateAboutPage("whyTitle", event.target.value)}
              maxLength={100}
              required
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
            />
          </label>
        </div>
        <label className="block text-sm font-semibold text-slate-700">
          Mission description
          <textarea
            value={content.aboutPage.missionDescription}
            onChange={(event) => updateAboutPage("missionDescription", event.target.value)}
            maxLength={5000}
            rows={5}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
          />
          <span className="mt-1 block text-xs font-normal text-slate-500">Use a blank line between paragraphs. Line breaks and whitespace are preserved on the page.</span>
        </label>
        <div className="grid gap-4 lg:grid-cols-3">
          {content.aboutPage.whyCards.map((card, index) => (
            <article key={index} className="space-y-3 rounded-xl border border-slate-200 p-4">
              <h3 className="text-sm font-bold text-slate-900">Why Choose Us card {index + 1}</h3>
              <label className="block text-sm font-semibold text-slate-700">
                Title
                <input
                  value={card.title}
                  onChange={(event) => updateWhyCard(index, "title", event.target.value)}
                  maxLength={100}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
                />
              </label>
              <label className="block text-sm font-semibold text-slate-700">
                Description
                <textarea
                  value={card.description}
                  onChange={(event) => updateWhyCard(index, "description", event.target.value)}
                  maxLength={2000}
                  rows={4}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
                />
                <span className="mt-1 block text-xs font-normal text-slate-500">Paragraph breaks and line breaks are preserved.</span>
              </label>
            </article>
          ))}
        </div>
      </section>

      <section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div>
          <h2 className="text-base font-bold text-slate-900">Terms &amp; Conditions</h2>
          <p className="mt-1 text-xs text-slate-500">Manage the sign-up agreement text and its ordered conditions. Paragraph breaks and line spacing are retained.</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block text-sm font-semibold text-slate-700">
            Modal heading
            <input
              value={content.termsAndConditions.title}
              onChange={(event) => updateTerms("title", event.target.value)}
              maxLength={120}
              required
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
            />
          </label>
          <label className="block text-sm font-semibold text-slate-700">
            Subtitle
            <input
              value={content.termsAndConditions.subtitle}
              onChange={(event) => updateTerms("subtitle", event.target.value)}
              maxLength={240}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
            />
          </label>
        </div>
        <label className="block text-sm font-semibold text-slate-700">
          Introductory notice
          <textarea
            value={content.termsAndConditions.notice}
            onChange={(event) => updateTerms("notice", event.target.value)}
            maxLength={2000}
            rows={3}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
          />
          <span className="mt-1 block text-xs font-normal text-slate-500">Line breaks and whitespace are preserved.</span>
        </label>
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-sm font-bold text-slate-900">Ordered conditions ({content.termsAndConditions.conditions.length})</h3>
            <button
              type="button"
              onClick={addTermCondition}
              disabled={content.termsAndConditions.conditions.length >= 50}
              className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Add condition
            </button>
          </div>
          {content.termsAndConditions.conditions.map((condition, index) => (
            <article key={index} className="space-y-3 rounded-xl border border-slate-200 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-bold text-slate-900">Condition {index + 1}</h4>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => reorderTermCondition(index, -1)}
                    disabled={index === 0}
                    aria-label={`Move condition ${index + 1} up`}
                    className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-semibold text-slate-700 disabled:opacity-40"
                  >
                    Move up
                  </button>
                  <button
                    type="button"
                    onClick={() => reorderTermCondition(index, 1)}
                    disabled={index === content.termsAndConditions.conditions.length - 1}
                    aria-label={`Move condition ${index + 1} down`}
                    className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-semibold text-slate-700 disabled:opacity-40"
                  >
                    Move down
                  </button>
                  <button
                    type="button"
                    onClick={() => removeTermCondition(index)}
                    className="rounded-lg border border-rose-200 px-2.5 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50"
                  >
                    Remove
                  </button>
                </div>
              </div>
              <label className="block text-sm font-semibold text-slate-700">
                Condition title
                <input
                  value={condition.title}
                  onChange={(event) => updateTermCondition(index, "title", event.target.value)}
                  maxLength={180}
                  required
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
                />
              </label>
              <label className="block text-sm font-semibold text-slate-700">
                Condition details
                <textarea
                  value={condition.description}
                  onChange={(event) => updateTermCondition(index, "description", event.target.value)}
                  maxLength={10000}
                  required
                  rows={5}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
                />
                <span className="mt-1 block text-xs font-normal text-slate-500">Use blank lines to separate paragraphs; leading spaces and line breaks are preserved.</span>
              </label>
            </article>
          ))}
        </div>
      </section>

      <section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div>
          <h2 className="text-base font-bold text-slate-900">Privacy Policy</h2>
          <p className="mt-1 text-xs text-slate-500">This content is published at the public Privacy Policy page. Review it for accuracy before submitting or updating Google OAuth verification.</p>
        </div>
        <label className="block text-sm font-semibold text-slate-700">
          Page title
          <input
            value={content.privacyPolicy.title}
            onChange={(event) => updatePrivacyPolicy("title", event.target.value)}
            maxLength={120}
            required
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
          />
        </label>
        <label className="block text-sm font-semibold text-slate-700">
          Policy text
          <textarea
            value={content.privacyPolicy.content}
            onChange={(event) => updatePrivacyPolicy("content", event.target.value)}
            maxLength={30000}
            rows={18}
            required
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
          />
          <span className="mt-1 block text-xs font-normal text-slate-500">Plain text only. Use blank lines to separate sections and paragraphs.</span>
        </label>
      </section>

      <section className="space-y-4">
        <div>
          <h2 className="text-base font-bold text-slate-900">Policy and benefit cards</h2>
          <p className="mt-1 text-xs text-slate-500">Choose a logo image and update the title and description for each card.</p>
        </div>
        <div className="grid gap-4 lg:grid-cols-3">
          {content.benefits.map((benefit, index) => (
            <article key={index} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <h3 className="font-bold text-slate-900">Card {index + 1}</h3>
              <div className="flex items-center gap-4">
                <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-slate-200 bg-slate-50">
                  {benefit.image
                    ? <img src={benefit.image} alt="" className="h-full w-full object-contain p-2" />
                    : <span className="text-xs text-slate-400">No image</span>}
                </div>
                <div>
                  <input
                    ref={(element) => { fileInputs.current[index] = element; }}
                    type="file"
                    accept="image/jpeg,.jfif,image/png,image/webp,image/avif,.avif"
                    className="sr-only"
                    aria-label={`Choose image for benefit card ${index + 1}`}
                    onChange={(event) => uploadImage(
                      event.target.files?.[0],
                      `benefit-${index}`,
                      (imageUrl) => updateBenefit(index, "image", imageUrl),
                    )}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputs.current[index]?.click()}
                    disabled={uploadingTarget !== null}
                    className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    {uploadingTarget === `benefit-${index}` ? "Uploading..." : "Select logo image"}
                  </button>
                  {benefit.image && (
                    <button
                      type="button"
                      onClick={() => updateBenefit(index, "image", "")}
                      className="ml-2 text-xs font-semibold text-rose-600 hover:text-rose-700"
                    >
                      Remove
                    </button>
                  )}
                  <p className="mt-1 text-[11px] text-slate-500">JPG, PNG, WebP, or AVIF; up to 10 MB.</p>
                </div>
              </div>
              <label className="block text-sm font-semibold text-slate-700">
                Title
                <input
                  value={benefit.title}
                  onChange={(event) => updateBenefit(index, "title", event.target.value)}
                  maxLength={80}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
                />
              </label>
              <label className="block text-sm font-semibold text-slate-700">
                Description
                <textarea
                  value={benefit.description}
                  onChange={(event) => updateBenefit(index, "description", event.target.value)}
                  maxLength={240}
                  rows={3}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
                />
              </label>
            </article>
          ))}
        </div>
      </section>

      <div className="flex justify-end">
        <button
          type="submit"
          disabled={saving || uploadingTarget !== null}
          className="rounded-xl bg-slate-950 px-5 py-3 text-sm font-bold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving ? "Saving..." : "Save storefront content"}
        </button>
      </div>
    </form>
  );
};

export default StorefrontContentSettings;
