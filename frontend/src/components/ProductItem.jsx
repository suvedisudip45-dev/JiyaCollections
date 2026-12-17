/* eslint-disable no-unused-vars */
/* eslint-disable react/prop-types */
import React, { useContext, useEffect, useRef, useState } from "react";
import { ShopContext } from "../context/ShopContext";
import { Link } from "react-router-dom";
import { Heart, Plus, X } from "lucide-react";
import BestSellerBadge from "./BestSellerBadge";
import useCarouselVisibility from "../hooks/useCarouselVisibility";
import {
  getCloudinaryDeliveryUrl,
  getCloudinaryImageSrcSet,
} from "../utils/cloudinaryDelivery";

const parseArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return [];

  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed;
    return typeof parsed === "string" ? [parsed] : [];
  } catch {
    return [value];
  }
};

const getOptionName = (option) =>
  typeof option === "string" ? option.trim() : String(option?.name || "").trim();

const ProductItem = ({
  id,
  image,
  name,
  price,
  discount,
  stockStatus,
  stockQuantity,
  variants,
  rating,
  reviewCount,
  tier,
  bestseller,
  compactBestsellerBadge = false,
  isUnisex,
  lowStockAlert,
  categoryImages,
  audienceCategory,
  compareSelected = false,
  compareDisabled = false,
  onToggleCompare,
}) => {
  const { products, currency, wishlist, toggleWishlist, addToCart, getMaxStock } =
    useContext(ShopContext);
  const [isImageHovered, setIsImageHovered] = useState(false);
  const [mobileImageIndex, setMobileImageIndex] = useState(0);
  const [isQuickAddOpen, setIsQuickAddOpen] = useState(false);
  const [quickAddSize, setQuickAddSize] = useState("");
  const [quickAddColor, setQuickAddColor] = useState("");
  const {
    ref: imageContainerRef,
    hasBeenVisible: hasImageBeenVisible,
  } = useCarouselVisibility();
  const touchGestureRef = useRef(null);
  const longPressTimerRef = useRef(null);
  const suppressImageClickRef = useRef(false);
  const product = products.find(
    (item) => String(item._id || item.id) === String(id)
  );
  const isWishlisted = wishlist.includes(id);
  const productTier = String(product?.tier || tier || "").trim().toUpperCase();
  const finalPrice = discount > 0 ? Math.round(price * (1 - discount / 100)) : price;

  const parsedVariants = parseArray(product?.variants ?? variants);
  const hasVariants = Array.isArray(parsedVariants) && parsedVariants.length > 0;
  const effectiveStock = hasVariants
    ? parsedVariants.reduce((sum, v) => sum + Math.max(0, Number(v.quantity || 0)), 0)
    : Number(product?.stockQuantity ?? stockQuantity ?? 0);

  const isOutOfStock = effectiveStock <= 0;
  const isReallyLowStock = effectiveStock > 0 && effectiveStock < 10;
  const isLowStock =
    !isOutOfStock && (Boolean(product?.lowStockAlert ?? lowStockAlert) || isReallyLowStock);
  const numRating = Number(rating) || 0;
  const gallery = parseArray(image).length
    ? parseArray(image)
    : parseArray(product?.image);
  let categoryImageMap = product?.categoryImages ?? categoryImages;
  if (typeof categoryImageMap === "string") {
    try {
      categoryImageMap = JSON.parse(categoryImageMap);
    } catch {
      categoryImageMap = {};
    }
  }
  const colorImageUrls = new Set(
    parseArray(product?.colorImages)
      .map((entry) => (typeof entry === "string" ? entry : entry?.image))
      .filter(Boolean)
  );
  const coverImages = gallery.filter(
    (imageUrl) => typeof imageUrl === "string" && imageUrl && !colorImageUrls.has(imageUrl)
  );
  const normalizedAudience = String(audienceCategory || "").trim().toLowerCase();
  const audienceKey = ["men", "man"].includes(normalizedAudience)
    ? "men"
    : ["women", "woman"].includes(normalizedAudience)
      ? "women"
      : "";
  const audienceImages = audienceKey ? categoryImageMap?.[audienceKey] : null;
  const primaryImage = audienceImages?.cover || coverImages[0] || "";
  const hoverImage = audienceImages?.hover || (
    audienceImages?.cover ? audienceImages.cover : coverImages[1] || primaryImage
  );
  const previewImages = [...new Set([primaryImage, hoverImage, ...coverImages].filter(Boolean))];
  const currentPreviewImage = previewImages[mobileImageIndex] || primaryImage;
  const displayedImage = isImageHovered ? hoverImage : currentPreviewImage;
  const displayedImageSrcSet = getCloudinaryImageSrcSet(displayedImage, [
    320,
    480,
    640,
  ]);
  const sizeOptions = [...new Set(
    parseArray(product?.sizes).map(getOptionName).filter(Boolean)
  )];
  const colorOptions = [...new Set(
    parseArray(product?.colors).map(getOptionName).filter(Boolean)
  )];
  const quickAddStock =
    product && quickAddSize && quickAddColor
      ? getMaxStock(product, quickAddSize, quickAddColor)
      : 0;

  useEffect(() => () => {
    if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
  }, []);

  const handleImagePointerDown = (event) => {
    if (
      event.pointerType !== "touch" ||
      previewImages.length < 2 ||
      event.target.closest("button")
    ) return;
    setIsImageHovered(false);
    suppressImageClickRef.current = false;
    const gesture = {
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      swiped: false,
      longPressed: false,
    };
    touchGestureRef.current = gesture;
    longPressTimerRef.current = window.setTimeout(() => {
      if (touchGestureRef.current !== gesture || gesture.moved) return;
      gesture.longPressed = true;
      suppressImageClickRef.current = true;
      setMobileImageIndex((current) => (current + 1) % previewImages.length);
    }, 450);
  };

  const handleImagePointerMove = (event) => {
    const gesture = touchGestureRef.current;
    if (!gesture || gesture.swiped || gesture.longPressed) return;
    const deltaX = event.clientX - gesture.startX;
    const deltaY = event.clientY - gesture.startY;
    if (Math.abs(deltaX) > 12 || Math.abs(deltaY) > 12) {
      gesture.moved = true;
      if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
    }
    if (Math.abs(deltaX) < 35 || Math.abs(deltaX) <= Math.abs(deltaY)) return;

    gesture.swiped = true;
    suppressImageClickRef.current = true;
    setMobileImageIndex((current) => (
      (current + (deltaX < 0 ? 1 : -1) + previewImages.length) % previewImages.length
    ));
  };

  const finishImagePointerGesture = () => {
    if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
    touchGestureRef.current = null;
  };

  const handleImageClickCapture = (event) => {
    if (!suppressImageClickRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    suppressImageClickRef.current = false;
  };

  const handleWishlistToggle = (event) => {
    event.preventDefault();
    event.stopPropagation();
    toggleWishlist(id);
  };

  const handleQuickAddClick = (event) => {
    event.preventDefault();
    event.stopPropagation();
    setIsQuickAddOpen(true);
  };

  const handleAddToCart = (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!quickAddStock) return;
    addToCart(id, quickAddSize, quickAddColor);
    setIsQuickAddOpen(false);
  };

  return (
    <article className="group relative block cursor-pointer text-[var(--ink)]">
      <div
        ref={imageContainerRef}
        className="product-card-image relative aspect-[3/4] overflow-hidden bg-stone-100 touch-pan-y"
        onPointerDown={handleImagePointerDown}
        onPointerMove={handleImagePointerMove}
        onPointerUp={finishImagePointerGesture}
        onPointerCancel={finishImagePointerGesture}
        onContextMenu={(event) => {
          if (suppressImageClickRef.current) event.preventDefault();
        }}
        onMouseEnter={() => setIsImageHovered(true)}
        onMouseLeave={() => {
          setIsImageHovered(false);
          setIsQuickAddOpen(false);
        }}
      >
        <Link
          aria-label={`View ${name}`}
          className="absolute inset-0 z-0"
          to={`/product/${id}`}
          tabIndex={-1}
          onClickCapture={handleImageClickCapture}
        >
          {hasImageBeenVisible && (
            <img
              className={`h-full w-full object-cover transition duration-500 ease-out ${
                isImageHovered ? "scale-105" : ""
              } ${isOutOfStock ? "opacity-60 grayscale" : ""}`}
              src={getCloudinaryDeliveryUrl(displayedImage, { width: 640 })}
              srcSet={displayedImageSrcSet || undefined}
              sizes="(max-width: 640px) 48vw, (max-width: 1024px) 30vw, 22vw"
              alt={name}
              loading="lazy"
            />
          )}
        </Link>

        <button
          type="button"
          onClick={handleWishlistToggle}
          aria-label={`${isWishlisted ? "Remove" : "Add"} ${name} ${isWishlisted ? "from" : "to"} wishlist`}
          className={`absolute right-2 top-0 z-10 flex h-11 w-11 items-center justify-center bg-transparent transition-colors hover:bg-transparent hover:text-red-600 ${
            isWishlisted ? "text-red-600" : "text-[var(--ink)]"
          }`}
        >
          <Heart
            size={20}
            strokeWidth={1.8}
            fill={isWishlisted ? "currentColor" : "none"}
            className="transition-colors hover:fill-red-600"
          />
        </button>

        {!isQuickAddOpen && bestseller && (
          <div className="absolute left-2 top-2 z-10">
            <BestSellerBadge compact={compactBestsellerBadge} />
          </div>
        )}

        {!isQuickAddOpen && isOutOfStock && discount > 0 && (
          <div className="absolute inset-x-2 bottom-2 z-10 flex items-center justify-between gap-1">
            <span className="whitespace-nowrap bg-[var(--accent)] px-1 py-1 text-[clamp(7px,1.8vw,9px)] font-bold text-white shadow-sm">
              Save {discount}%
            </span>
            <span className="whitespace-nowrap rounded-sm border border-white/80 bg-[#9f3b2b] px-1 py-1 text-[clamp(7px,1.8vw,9px)] font-bold uppercase tracking-[0.04em] text-white shadow-sm">
              OUT OF STOCK
            </span>
          </div>
        )}

        {!isQuickAddOpen && !isOutOfStock && discount > 0 && (
          <span
            className="absolute bottom-3 left-3 z-10 whitespace-nowrap bg-[var(--accent)] px-2.5 py-1 text-[9px] font-bold tracking-[0.08em] text-white shadow-sm"
          >
            Save {discount}%
          </span>
        )}

        {!isQuickAddOpen && isOutOfStock && discount <= 0 && (
          <span className="absolute bottom-2 right-2 z-10 whitespace-nowrap rounded-sm border border-white/80 bg-[#9f3b2b] px-2 py-1 text-[clamp(8px,2.2vw,10px)] font-bold uppercase tracking-[0.08em] text-white shadow-sm">
            OUT OF STOCK
          </span>
        )}

        {!isQuickAddOpen && !isOutOfStock && isLowStock && (
          <span className="absolute bottom-3 right-3 z-10 whitespace-nowrap bg-[var(--accent)] px-2.5 py-1 text-[9px] font-semibold uppercase tracking-[0.12em] text-white">
            {isReallyLowStock ? `Low in stock · ${effectiveStock} left` : "Low in stock"}
          </span>
        )}

        {!isOutOfStock && !isQuickAddOpen && (
          <button
            type="button"
            onClick={handleQuickAddClick}
            aria-label={`Add ${name} to cart`}
            className={`absolute inset-x-0 bottom-0 z-20 hidden min-h-10 items-center justify-center bg-[#d85b3f] px-3 text-xs font-bold uppercase tracking-wide text-white shadow-sm transition-[opacity,transform] duration-700 ease-out hover:bg-[#c24e34] focus-visible:translate-y-0 focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d85b3f] sm:flex ${
              isImageHovered ? "translate-y-0 opacity-100" : "translate-y-full opacity-0"
            }`}
          >
            Add to cart
          </button>
        )}

        {isQuickAddOpen && (
          <div className="absolute inset-x-2 bottom-2 z-30 max-h-[75%] overflow-y-auto bg-white p-3 shadow-lg">
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-xs font-bold text-[var(--ink)]">Choose options</p>
                <button
                  type="button"
                  onClick={() => setIsQuickAddOpen(false)}
                  aria-label="Close quick add"
                  className="flex h-7 w-7 items-center justify-center text-[var(--ink)] hover:bg-stone-100"
                >
                  <X size={15} />
                </button>
              </div>

              {sizeOptions.length > 0 && colorOptions.length > 0 ? (
                <>
                  <label className="block text-[10px] font-semibold text-[var(--muted)]">
                    Size
                    <select
                      value={quickAddSize}
                      onChange={(event) => setQuickAddSize(event.target.value)}
                      className="mt-1 h-9 w-full border border-[var(--line)] bg-white px-2 text-xs text-[var(--ink)]"
                    >
                      <option value="">Select size</option>
                      {sizeOptions.map((option) => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                    </select>
                  </label>
                  <label className="block text-[10px] font-semibold text-[var(--muted)]">
                    Color
                    <select
                      value={quickAddColor}
                      onChange={(event) => setQuickAddColor(event.target.value)}
                      className="mt-1 h-9 w-full border border-[var(--line)] bg-white px-2 text-xs text-[var(--ink)]"
                    >
                      <option value="">Select color</option>
                      {colorOptions.map((option) => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                    </select>
                  </label>
                  {quickAddSize && quickAddColor && quickAddStock <= 0 && (
                    <p className="text-[10px] font-semibold text-red-600">
                      This size and color are unavailable.
                    </p>
                  )}
                  <button
                    type="button"
                    onClick={handleAddToCart}
                    disabled={!quickAddStock}
                    className="flex min-h-9 w-full items-center justify-center bg-[var(--ink)] px-3 text-xs font-bold text-white transition-colors hover:bg-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Add to cart
                  </button>
                </>
              ) : (
                <p className="text-[11px] leading-4 text-[var(--muted)]">
                  Product options are unavailable here.{" "}
                  <Link className="font-semibold text-[var(--ink)] underline" to={`/product/${id}`}>
                    View product
                  </Link>
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="border-b border-[var(--line)] pb-4 pt-4">
        {/* Rating summary */}
        {numRating > 0 ? (
          <div className="flex items-center gap-1.5 mb-1">
            <svg className="w-3.5 h-3.5 fill-current text-[var(--accent)]" viewBox="0 0 20 20">
              <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
            </svg>
            <span className="text-xs font-semibold text-[var(--ink)]">{numRating.toFixed(1)}</span>
            {reviewCount > 0 && (
              <span className="text-[11px] text-[var(--muted)]">({reviewCount})</span>
            )}
          </div>
        ) : (
          <div className="h-4"></div>
        )}

        <div className="flex items-center justify-between gap-2">
          <p className="min-w-0 flex-1 truncate text-[14px] font-semibold text-[var(--ink)] transition-colors group-hover:text-[var(--accent)]">
            <Link to={`/product/${id}`}>{name}</Link>
          </p>
          {!isOutOfStock && (
            <button
              type="button"
              onClick={handleQuickAddClick}
              aria-label={`Add ${name} to cart`}
              className="flex h-7 w-7 shrink-0 items-center justify-center border border-[var(--ink)] text-[var(--ink)] transition-colors hover:bg-[var(--ink)] hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] sm:hidden"
            >
              <Plus size={15} strokeWidth={1.8} />
            </button>
          )}
        </div>

        {["S", "A", "B"].includes(productTier) && (
          <span className="mt-1 inline-flex rounded-full border border-[var(--line)] bg-[var(--paper)] px-2 py-0.5 text-[9px] font-bold uppercase tracking-[0.08em] text-[var(--muted)]">
            Tier {productTier}
          </span>
        )}

        {discount > 0 ? (
          <div className="mt-1 flex items-center gap-2 tabular-nums">
            <span className="text-sm font-bold text-[var(--accent)]">
              {currency}{Number(finalPrice).toLocaleString()}
            </span>
            <span className="text-xs text-[var(--muted)] line-through">
              {currency}{Number(price).toLocaleString()}
            </span>
          </div>
        ) : (
          <p className="mt-1 text-sm font-semibold tabular-nums text-[var(--ink)]">
            {currency}{Number(price).toLocaleString()}
          </p>
        )}
        {onToggleCompare && (
          <label
            title={compareDisabled && !compareSelected ? "Remove a selected product to compare another." : undefined}
            className={`mt-2 flex min-h-8 w-fit cursor-pointer items-center gap-2 text-[11px] font-medium text-[var(--muted)] ${
              compareDisabled && !compareSelected ? "cursor-not-allowed opacity-50" : "hover:text-[var(--ink)]"
            }`}
          >
            <input
              type="checkbox"
              checked={compareSelected}
              disabled={compareDisabled && !compareSelected}
              onChange={onToggleCompare}
              aria-label={`${compareSelected ? "Remove" : "Add"} ${name} ${compareSelected ? "from" : "to"} comparison`}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>Compare</span>
          </label>
        )}
      </div>
    </article>
  );
};

export default ProductItem;
