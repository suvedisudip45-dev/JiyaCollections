import { useContext, useEffect, useState, useRef } from "react";
import { useParams, Link } from "react-router-dom";
import axios from "axios";
import { ShopContext } from "../context/ShopContext";
import { assets } from "../assets/assets";
import RelatedProducts from "../components/RelatedProducts";
import ReviewSection from "../components/ReviewSection";
import StructuredDescriptionContent from "../components/StructuredDescriptionContent";
import SeoHead from "../components/SeoHead";
import BestSellerBadge from "../components/BestSellerBadge";
import { cleanSeoText, getAbsoluteSiteUrl } from "../utils/seo";
import { toast } from "react-toastify";
import {
  Heart,
  ShoppingBag,
  Zap,
  Ruler,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  MessageCircle,
  BookOpen,
  Shirt,
  Maximize2,
  X,
  Check,
  Info,
} from "lucide-react";

const parseJsonArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
};

const getProductPoints = (value) => parseJsonArray(value)
  .filter((point) => typeof point === "string" && point.trim());

const getColorImage = (product, selectedColor) => {
  const key = String(selectedColor || "").trim().toLowerCase();
  if (!key) return "";
  const colorImages = parseJsonArray(product?.colorImages);
  return colorImages.find((entry) => String(entry?.color || "").trim().toLowerCase() === key)?.image || "";
};

const getProductColorNames = (product) => {
  const productColors = parseJsonArray(product?.colors)
    .map((color) => typeof color === "object" ? color?.name : color)
    .filter((color) => typeof color === "string" && color.trim());
  const colorImageNames = parseJsonArray(product?.colorImages)
    .map((entry) => entry?.color)
    .filter((color) => typeof color === "string" && color.trim());
  return [...new Map(
    [
      ...productColors,
      ...colorImageNames,
      ...parseJsonArray(product?.variants).map((variant) => variant?.color),
    ]
      .filter((color) => typeof color === "string" && color.trim())
      .map((color) => [color.trim().toLowerCase(), color.trim()])
  ).values()];
};

const getAvailableColorNames = (product) => {
  const variants = parseJsonArray(product?.variants);
  const colorNames = getProductColorNames(product);

  if (!variants.length) return colorNames;
  return colorNames.filter((color) => variants.some((variant) =>
    String(variant?.color || "").trim().toLowerCase() === color.toLowerCase() &&
    Number(variant?.quantity || 0) > 0
  ));
};

const getDescriptionSummary = (section) => {
  if (typeof section === "string") return section;
  if (!section || typeof section !== "object" || !Array.isArray(section.blocks)) return "";

  return section.blocks.flatMap((block) => {
    if (block?.type === "paragraph" && typeof block.text === "string") return [block.text];
    if (block?.type === "list" && Array.isArray(block.items)) return block.items.filter((item) => typeof item === "string");
    if (block?.type === "table" && Array.isArray(block.rows)) {
      return block.rows.map((row) => Array.isArray(row) ? row.filter(Boolean).join(" · ") : "");
    }
    return [];
  }).filter(Boolean).join(" ");
};

const getProductBio = (description) => {
  if (typeof description !== "string" || !description.trim().startsWith("{")) {
    return description || "";
  }

  try {
    const parsed = JSON.parse(description);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return getDescriptionSummary(parsed.about);
    }
    return typeof parsed === "string" ? parsed : "";
  } catch {
    return description;
  }
};

const getProductSizeChart = (description) => {
  let parsed = description;
  if (typeof description === "string") {
    try {
      parsed = JSON.parse(description);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;

  const chart = parsed.sizeChart;
  if (
    chart
    && Array.isArray(chart.headers)
    && chart.headers.length >= 2
    && Array.isArray(chart.rows)
    && chart.rows.length > 0
  ) {
    return {
      title: chart.title || "Garment Sizing Guide",
      subtitle: chart.subtitle || "",
      headers: chart.headers.map((header) => String(header ?? "")),
      rows: chart.rows.map((row) => chart.headers.map((_, index) => String(row?.[index] ?? ""))),
      fitTip: chart.fitTip || "",
    };
  }

  const legacyBlocks = Array.isArray(parsed.sizeFit?.blocks) ? parsed.sizeFit.blocks : [];
  const legacyTable = legacyBlocks.find((block) =>
    block?.type === "table" && Array.isArray(block.headers) && Array.isArray(block.rows)
  );
  const fitTip = legacyBlocks.flatMap((block) => (
    block?.type === "paragraph" ? [block.text] :
      block?.type === "list" && Array.isArray(block.items) ? block.items : []
  )).filter((text) => typeof text === "string" && text).join("\n");

  if (
    !legacyTable
    || legacyTable.headers.length < 2
    || legacyTable.rows.length === 0
  ) return null;
  return {
    title: "Garment Sizing Guide",
    subtitle: "",
    headers: legacyTable ? legacyTable.headers.map((header) => String(header ?? "")) : [],
    rows: legacyTable
      ? legacyTable.rows.map((row) => legacyTable.headers.map((_, index) => String(row?.[index] ?? "")))
      : [],
    fitTip,
  };
};

const Product = () => {
  const { productId } = useParams();
  const { products, backendUrl, currency, addToCart, wishlist, toggleWishlist, navigate, priceLocation, resolveLocationPrices } =
    useContext(ShopContext);

  const [productData, setProductData] = useState(false);
  const [productLoadError, setProductLoadError] = useState("");
  const [image, setImage] = useState("");
  const [activeImageIndex, setActiveImageIndex] = useState(0);
  const [size, setSize] = useState("");
  const [color, setColor] = useState("");
  const [quantity, setQuantity] = useState(1);
  const [isImageTransitioning, setIsImageTransitioning] = useState(false);
  const [activeTab, setActiveTab] = useState("reviews"); // "description" | "details" | "reviews"
  const [reviewStats, setReviewStats] = useState({ totalReviews: 0, averageRating: 0 });
  const [isSizeGuideOpen, setIsSizeGuideOpen] = useState(false);
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);
  const [isAddedAnimation, setIsAddedAnimation] = useState(false);
  const [showStickyBar, setShowStickyBar] = useState(false);
  const [variantPriceQuote, setVariantPriceQuote] = useState(null);
  const [variantPriceStatus, setVariantPriceStatus] = useState("idle");

  // Zoom on hover state
  const [isZoomed, setIsZoomed] = useState(false);
  const [zoomPosition, setZoomPosition] = useState({ x: 0, y: 0 });

  const mainActionRef = useRef(null);
  const carouselRef = useRef(null);

  const initializeProductData = (matched) => {
    setProductLoadError("");
    setProductData(matched);
    const imageList = [...new Set(parseJsonArray(matched.image).filter(Boolean))];
    let initialImg = imageList[0] || "";
    let initialSize = matched.sizes && matched.sizes.length > 0 ? matched.sizes[0] : "";
    let initialColor = "";
    const productColorNames = getProductColorNames(matched);

    const parsedVariants = parseJsonArray(matched.variants);
    const featuredVariant = parsedVariants.find((variant) => variant.isFeatured && variant.image);
    if (featuredVariant) {
      initialImg = featuredVariant.image;
      if (featuredVariant.size) initialSize = featuredVariant.size;
      if (featuredVariant.color) initialColor = featuredVariant.color;
    } else if (productColorNames.length > 0) {
      const firstColor = productColorNames[0];
      initialColor = firstColor;
      initialImg = getColorImage(matched, firstColor) || initialImg;
    }
    const availableColors = getAvailableColorNames(matched);
    if (availableColors.length === 1) {
      initialColor = availableColors[0];
      const availableVariant = parsedVariants.find((variant) =>
        String(variant?.color || "").trim().toLowerCase() === initialColor.toLowerCase() &&
        Number(variant?.quantity || 0) > 0 &&
        String(variant?.size || "").trim().toLowerCase() === String(initialSize || "").trim().toLowerCase()
      ) || parsedVariants.find((variant) =>
        String(variant?.color || "").trim().toLowerCase() === initialColor.toLowerCase() &&
        Number(variant?.quantity || 0) > 0
      );
      initialImg = getColorImage(matched, initialColor) || availableVariant?.image || initialImg;
    }

    const availableVariants = parsedVariants.filter((variant) => Number(variant?.quantity || 0) > 0);
    if (availableVariants.length > 0) {
      const matchesSelection = (variantValue, selectedValue) => (
        !selectedValue ||
        String(variantValue || "").trim().toLowerCase() === String(selectedValue).trim().toLowerCase()
      );
      const selectedAvailableVariant = availableVariants.find((variant) =>
        matchesSelection(variant.size, initialSize) &&
        matchesSelection(variant.color, initialColor)
      ) || availableVariants.find((variant) => variant === featuredVariant) || availableVariants[0];

      initialSize = selectedAvailableVariant.size || initialSize;
      initialColor = selectedAvailableVariant.color || initialColor;
      initialImg = selectedAvailableVariant.image ||
        getColorImage(matched, selectedAvailableVariant.color) ||
        initialImg;
    }

    setImage(initialImg);
    const foundIndex = imageList.indexOf(initialImg);
    setActiveImageIndex(foundIndex >= 0 ? foundIndex : 0);
    setSize(initialSize);
    setColor(initialColor);
    setQuantity(1);
  };

  useEffect(() => {
    let active = true;
    const matched = products.find(
      (item) => item._id === productId || item.id === productId
    );
    if (matched) {
      initializeProductData(matched);
    } else {
      setProductData(false);
      setProductLoadError("");
      axios.post(`${backendUrl}/api/product/single`, {
        productId,
        province: priceLocation?.province || "",
        district: priceLocation?.district || "",
      }).then((response) => {
        if (!response.data?.success || !response.data?.product) {
          throw new Error(response.data?.message || "Product not found.");
        }
        if (active) initializeProductData(response.data.product);
      }).catch((error) => {
        if (active) {
          setProductLoadError(error.response?.data?.message || error.message || "Unable to load this product.");
        }
      });
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
    return () => {
      active = false;
    };
  }, [productId, products, backendUrl, priceLocation?.province, priceLocation?.district]);

  const locationPriceKey = JSON.stringify({
    productId: productData?._id || productData?.id || "",
    size,
    color,
    quantity,
    province: priceLocation?.province || "",
    district: priceLocation?.district || "",
    ncmBranch: priceLocation?.ncmBranch || "",
  });

  useEffect(() => {
    const currentProductId = productData?._id || productData?.id;
    if (!currentProductId || !priceLocation?.province || !priceLocation?.district) {
      setVariantPriceQuote(null);
      setVariantPriceStatus("idle");
      return undefined;
    }
    let active = true;
    setVariantPriceStatus("loading");
    resolveLocationPrices({
      items: [{ productId: currentProductId, size, color, quantity }],
      province: priceLocation.province,
      district: priceLocation.district,
      ncmBranch: priceLocation.ncmBranch || "",
    }).then((result) => {
      if (active) {
        setVariantPriceQuote({ key: locationPriceKey, ...result.items[0] });
        setVariantPriceStatus("ready");
      }
    }).catch(() => {
      if (active) {
        setVariantPriceQuote(null);
        setVariantPriceStatus("error");
      }
    });
    return () => { active = false; };
  }, [locationPriceKey, productData?._id, productData?.id, priceLocation?.province, priceLocation?.district, priceLocation?.ncmBranch]);

  // Observer for sticky bottom bar
  useEffect(() => {
    const handleScroll = () => {
      if (mainActionRef.current) {
        const rect = mainActionRef.current.getBoundingClientRect();
        setShowStickyBar(rect.bottom < 0);
      }
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  // Scroll the mobile carousel to a specific image index
  const scrollCarouselToIndex = (idx) => {
    if (!carouselRef.current) return;
    const containerWidth = carouselRef.current.offsetWidth;
    carouselRef.current.scrollTo({
      left: containerWidth * idx,
      behavior: "smooth",
    });
  };

  // Smooth animated image switch
  const switchImageSmoothly = (newUrl, index = -1) => {
    if (!newUrl || newUrl === image) return;
    setIsImageTransitioning(true);
    setTimeout(() => {
      setImage(newUrl);
      let resolvedIdx = index;
      if (index >= 0) {
        setActiveImageIndex(index);
        resolvedIdx = index;
      } else if (productData) {
        const imgList = [...new Set(parseJsonArray(productData.image).filter(Boolean))];
        const idx = imgList.indexOf(newUrl);
        if (idx >= 0) {
          setActiveImageIndex(idx);
          resolvedIdx = idx;
        }
      }
      // Sync mobile carousel position
      if (resolvedIdx >= 0) scrollCarouselToIndex(resolvedIdx);
      setIsImageTransitioning(false);
    }, 120);
  };

  // Switch variety by selecting color
  const handleSelectColor = (selectedColor) => {
    setColor(selectedColor);

    if (productData) {
      const colorVariants = parseJsonArray(productData.variants).filter((variant) =>
        String(variant?.color || "").trim().toLowerCase() === selectedColor.trim().toLowerCase()
      );
      const selectedSizeVariant = colorVariants.find((variant) =>
        String(variant?.size || "").trim().toLowerCase() === size.trim().toLowerCase() &&
        Number(variant?.quantity || 0) > 0 &&
        variant.image
      );
      const colorImage = getColorImage(productData, selectedColor) ||
        selectedSizeVariant?.image ||
        colorVariants.find((variant) => Number(variant?.quantity || 0) > 0 && variant.image)?.image ||
        colorVariants.find((variant) => variant.image)?.image;
      if (colorImage) switchImageSmoothly(colorImage);
    }
  };

  // Switch size
  const handleSelectSize = (selectedSize) => {
    setSize(selectedSize);

  };

  // Click thumbnail
  const handleThumbnailClick = (thumbUrl, index) => {
    switchImageSmoothly(thumbUrl, index);

    // If this thumbnail matches a specific variety, auto-select that variety
    if (productData) {
      const colorImage = parseJsonArray(productData.colorImages).find((entry) => entry?.image === thumbUrl);
      if (colorImage?.color) setColor(colorImage.color);
    }
  };

  const handleNextImage = () => {
    const imgList = [...new Set(parseJsonArray(productData.image).filter(Boolean))];
    const nextIdx = (activeImageIndex + 1) % imgList.length;
    handleThumbnailClick(imgList[nextIdx], nextIdx);
  };

  const handlePrevImage = () => {
    const imgList = [...new Set(parseJsonArray(productData.image).filter(Boolean))];
    const prevIdx = (activeImageIndex - 1 + imgList.length) % imgList.length;
    handleThumbnailClick(imgList[prevIdx], prevIdx);
  };

  // Zoom handlers
  const handleMouseMove = (e) => {
    const { left, top, width, height } = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - left) / width) * 100;
    const y = ((e.clientY - top) / height) * 100;
    setZoomPosition({ x, y });
  };

  // Quantity stepper
  const handleQuantityStep = (direction) => {
    if (direction === "inc") {
      if (currentVariantStock > 0 && quantity >= currentVariantStock) {
        toast.info(`Max available stock (${currentVariantStock}) reached.`);
        return;
      }
      setQuantity((prev) => prev + 1);
    } else if (direction === "dec" && quantity > 1) {
      setQuantity((prev) => prev - 1);
    }
  };

  const handleAddToCart = () => {
    if (isOutOfStock || currentVariantStock <= 0) {
      toast.error("This product/variety is currently out of stock!");
      return;
    }
    if (!size && productData.sizes && productData.sizes.length > 0) {
      toast.error("Please select a size first");
      return;
    }
    if (getProductColorNames(productData).length > 0 && !color) {
      toast.error("Please select a color first");
      return;
    }

    for (let i = 0; i < quantity; i++) {
      addToCart(productData._id || productData.id, size, color);
    }

    setIsAddedAnimation(true);
    setTimeout(() => setIsAddedAnimation(false), 2000);
  };

  const handleBuyNow = () => {
    if (isOutOfStock || currentVariantStock <= 0) {
      toast.error("This product/variety is currently out of stock!");
      return;
    }
    if (!size && productData.sizes && productData.sizes.length > 0) {
      toast.error("Please select a size first");
      return;
    }
    if (getProductColorNames(productData).length > 0 && !color) {
      toast.error("Please select a color first");
      return;
    }

    addToCart(productData._id || productData.id, size, color);
    navigate("/cart");
  };

  const renderTopStars = (score) => {
    const rounded = Math.round(score || 5);
    const stars = [];
    for (let i = 1; i <= 5; i++) {
      stars.push(
        <img
          key={i}
          className="w-4 h-4"
          src={i <= rounded ? assets.star_icon : assets.star_dull_icon}
          alt=""
        />
      );
    }
    return stars;
  };

  // Color hex palette
  const getColorHex = (name) => {
    const map = {
      black: "#171717",
      white: "#FFFFFF",
      offwhite: "#F5F5F0",
      red: "#DC2626",
      blue: "#2563EB",
      navy: "#1E3A8A",
      "navy blue": "#1E3A8A",
      green: "#16A34A",
      yellow: "#EAB308",
      gray: "#6B7280",
      grey: "#6B7280",
      pink: "#EC4899",
      purple: "#9333EA",
      brown: "#78350F",
      orange: "#EA580C",
      maroon: "#800000",
      olive: "#556B2F",
      cream: "#FFFDD0",
      beige: "#D8C6B0",
      charcoal: "#374151",
      lavender: "#E6E6FA",
    };
    return map[(name || "").toLowerCase().trim()] || null;
  };

  if (!productData) {
    return (
      <>
        <SeoHead
          title="Clothing product | Pokhara Threads"
          description="Explore contemporary clothing at Pokhara Threads in Nepal."
          path={`/product/${encodeURIComponent(productId)}`}
          noindex={Boolean(productLoadError)}
        />
        <div className="min-h-[60vh] flex flex-col justify-center items-center gap-3">
          {productLoadError ? (
            <>
              <p className="text-sm font-semibold text-gray-700">{productLoadError}</p>
              <Link to="/shop" className="text-xs font-bold uppercase tracking-widest text-gray-500 underline">
                Return to shop
              </Link>
            </>
          ) : (
            <>
              <div className="w-10 h-10 border-3 border-black border-t-transparent rounded-full animate-spin"></div>
              <p className="text-xs font-semibold uppercase tracking-widest text-gray-500">
                Loading garment details...
              </p>
            </>
          )}
        </div>
      </>
    );
  }

  // Parse variants for stock
  let parsedVariants =
    typeof productData.variants === "string"
      ? JSON.parse(productData.variants || "[]")
      : productData.variants || [];
  if (!Array.isArray(parsedVariants)) parsedVariants = [];
  const hasVariants = parsedVariants.length > 0;

  const totalProductStock = hasVariants
    ? parsedVariants.reduce(
        (sum, v) => sum + Math.max(0, Number(v.quantity || 0)),
        0
      )
    : Math.max(0, Number(productData.stockQuantity || 0));
  const productColorNames = getProductColorNames(productData);

  let currentVariant = null;
  if (hasVariants && size && color) {
    currentVariant = parsedVariants.find(
      (v) =>
        (v.size || "").trim().toLowerCase() === (size || "").trim().toLowerCase() &&
        (v.color || "").trim().toLowerCase() === (color || "").trim().toLowerCase()
    );
  } else if (hasVariants && size) {
    currentVariant = parsedVariants.find(
      (v) => (v.size || "").trim().toLowerCase() === (size || "").trim().toLowerCase()
    );
  } else if (hasVariants && color) {
    currentVariant = parsedVariants.find(
      (v) => (v.color || "").trim().toLowerCase() === (color || "").trim().toLowerCase()
    );
  }

  const currentVariantStock = hasVariants
    ? currentVariant
      ? Math.max(0, Number(currentVariant.quantity ?? 0))
      : size && color
      ? 0
      : totalProductStock
    : Math.max(0, Number(productData.stockQuantity || 0));

  const isOutOfStock =
    totalProductStock <= 0 ||
    (size && color && hasVariants ? currentVariantStock <= 0 : false);

  const isReallyLowStock = currentVariantStock > 0 && currentVariantStock <= 5;
  const showLowStock =
    !isOutOfStock && (Boolean(productData.lowStockAlert) || isReallyLowStock);

  const imageList = [...new Set(parseJsonArray(productData.image).filter(Boolean))];
  const sizeChart = getProductSizeChart(productData.description);
  const productBio = getProductBio(productData.description);

  const currentActiveImage = image || imageList[0];
  const currentVariantPrice = variantPriceQuote?.key === locationPriceKey ? variantPriceQuote : null;
  const displayDiscount = currentVariantPrice?.effectiveDiscountPercentage ?? Number(productData.discount || 0);
  const finalPrice = currentVariantPrice
    ? Number(currentVariantPrice.effectiveUnitPrice)
    : displayDiscount > 0
      ? Math.round(Number(productData.price) * (1 - displayDiscount / 100))
      : Number(productData.price || 0);
  const isWishlisted = wishlist.includes(productData._id || productData.id);
  const productCanonicalPath = `/product/${encodeURIComponent(productData._id || productData.id || productId)}`;
  const productCanonicalUrl = getAbsoluteSiteUrl(productCanonicalPath);
  const productSeoDescription = cleanSeoText(
    productBio ||
      `${productData.name} from Pokhara Threads. Explore contemporary clothing online in Nepal.`,
    160
  );
  const productStructuredData = [
    {
      "@context": "https://schema.org",
      "@type": "Product",
      name: productData.name,
      description: productSeoDescription,
      ...(imageList.length ? { image: imageList } : {}),
      ...(productData.sku ? { sku: productData.sku } : {}),
      ...(productData.category
        ? { category: productData.category }
        : {}),
      brand: { "@type": "Brand", name: "Pokhara Threads" },
      offers: {
        "@type": "Offer",
        url: productCanonicalUrl,
        priceCurrency: "NPR",
        price: Number(finalPrice),
        availability: isOutOfStock
          ? "https://schema.org/OutOfStock"
          : "https://schema.org/InStock",
        itemCondition: "https://schema.org/NewCondition",
        seller: { "@type": "Organization", name: "Pokhara Threads" },
      },
      ...(reviewStats.totalReviews > 0 && reviewStats.averageRating > 0
        ? {
            aggregateRating: {
              "@type": "AggregateRating",
              ratingValue: reviewStats.averageRating,
              reviewCount: reviewStats.totalReviews,
              bestRating: 5,
              worstRating: 1,
            },
          }
        : {}),
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: getAbsoluteSiteUrl("/") },
        { "@type": "ListItem", position: 2, name: "Shop", item: getAbsoluteSiteUrl("/shop") },
        { "@type": "ListItem", position: 3, name: productData.name, item: productCanonicalUrl },
      ],
    },
  ];

  return (
    <>
    <SeoHead
      title={`${productData.name}${productData.category ? ` | ${productData.category}` : ""} | Pokhara Threads`}
      description={productSeoDescription}
      path={productCanonicalPath}
      image={imageList[0] || ""}
      pageType="product"
      structuredData={productStructuredData}
    />
    <div className="product-detail-page min-w-0 pt-4 pb-20 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 animate-fade-in">
      {/* --- Breadcrumbs --- */}
      <nav
        aria-label="Breadcrumb"
        className="flex items-center gap-2 text-xs text-gray-500 py-3 mb-6 border-b border-stone-200/80 overflow-x-auto whitespace-nowrap scrollbar-none"
      >
        <Link
          to="/"
          className="hover:text-black transition-colors font-medium"
        >
          Home
        </Link>
        <span className="text-gray-300">/</span>
        <Link
          to="/shop"
          className="hover:text-black transition-colors font-medium"
        >
          Shop
        </Link>
        <span className="text-gray-300">/</span>
        <span className="text-gray-900 font-semibold truncate max-w-[200px] sm:max-w-xs">
          {productData.name}
        </span>
      </nav>

      {/* --- Main Product Grid --- */}
      <div className="grid min-w-0 grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 xl:gap-16 items-start">
        {/* ================= LEFT COLUMN: IMAGERY ================= */}
        <div className="min-w-0 lg:col-span-7">

          {/* ─── MOBILE CAROUSEL (hidden on md+) ─── */}
          <div className="md:hidden relative select-none">
            {/* Swipeable Scroll Container */}
            <div
              ref={carouselRef}
              className="flex overflow-x-auto snap-x snap-mandatory scrollbar-none rounded-2xl"
              style={{ scrollSnapType: "x mandatory", WebkitOverflowScrolling: "touch" }}
              onScroll={(e) => {
                const containerWidth = e.currentTarget.offsetWidth;
                if (containerWidth === 0) return;
                const newIdx = Math.round(e.currentTarget.scrollLeft / containerWidth);
                if (newIdx !== activeImageIndex && newIdx >= 0 && newIdx < imageList.length) {
                  setActiveImageIndex(newIdx);
                  setImage(imageList[newIdx]);
                  const colorImage = parseJsonArray(productData.colorImages).find((entry) => entry?.image === imageList[newIdx]);
                  if (colorImage?.color) setColor(colorImage.color);
                }
              }}
            >
              {imageList.map((item, index) => (
                <div
                  key={index}
                  className="flex-shrink-0 w-full snap-center"
                  style={{ scrollSnapAlign: "center" }}
                >
                  <div
                    className="relative w-full aspect-[4/5] bg-stone-100 overflow-hidden"
                    onClick={() => setIsLightboxOpen(true)}
                  >
                    <img
                      src={item}
                      alt={`${productData.name} — view ${index + 1}`}
                      className="w-full h-full object-cover object-center"
                      loading={index === 0 ? "eager" : "lazy"}
                    />
                  </div>
                </div>
              ))}
            </div>

            {/* Floating overlay badges on mobile (positioned absolutely over the carousel) */}
            <div className="pointer-events-none absolute top-3 left-3 z-20 flex flex-col items-start gap-1.5">
              {productData.bestseller && (
                <BestSellerBadge />
              )}
            </div>

            {/* Discount + Wishlist badges */}
            <div className="absolute top-3 right-3 z-20 flex items-center gap-2">
              {displayDiscount > 0 && (
                <span className="bg-[#d85b3f] text-white text-[11px] font-black tracking-wider px-3 py-1 rounded-full shadow-md">
                  Save {displayDiscount}%
                </span>
              )}
              <button
                onClick={(e) => {
                  e.preventDefault();
                  toggleWishlist(productData._id || productData.id);
                }}
                className={`w-10 h-10 rounded-full flex items-center justify-center transition-all backdrop-blur-md border shadow-sm cursor-pointer ${
                  isWishlisted
                    ? "bg-[#d85b3f] text-white border-[#d85b3f] scale-105"
                    : "bg-white/90 text-gray-800 border-stone-200"
                }`}
                aria-label="Save to wishlist"
              >
                <Heart size={18} fill={isWishlisted ? "currentColor" : "none"} strokeWidth={2} />
              </button>
            </div>

            {/* Out of Stock Overlay */}
            {isOutOfStock && (
              <div className="absolute inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center z-30 pointer-events-none rounded-2xl">
                <div className="bg-white text-black font-black text-xs px-6 py-3 rounded-2xl shadow-2xl uppercase tracking-widest border border-stone-300">
                  Out of Stock
                </div>
              </div>
            )}

            {/* Arrow Buttons — mobile always visible on sides */}
            {imageList.length > 1 && (
              <>
                <button
                  onClick={() => scrollCarouselToIndex(Math.max(activeImageIndex - 1, 0))}
                  disabled={activeImageIndex === 0}
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-white/85 text-black border border-stone-200 shadow-md flex items-center justify-center cursor-pointer disabled:opacity-30 active:scale-95 transition-all"
                  aria-label="Previous image"
                >
                  <ChevronLeft size={18} strokeWidth={2.5} />
                </button>
                <button
                  onClick={() => scrollCarouselToIndex(Math.min(activeImageIndex + 1, imageList.length - 1))}
                  disabled={activeImageIndex === imageList.length - 1}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-white/85 text-black border border-stone-200 shadow-md flex items-center justify-center cursor-pointer disabled:opacity-30 active:scale-95 transition-all"
                  aria-label="Next image"
                >
                  <ChevronRight size={18} strokeWidth={2.5} />
                </button>
              </>
            )}

            {/* Dot Indicators + Expand Button */}
            <div className="absolute bottom-3.5 left-0 right-0 z-20 flex items-center justify-center gap-1.5">
              {imageList.map((_, idx) => (
                <button
                  key={idx}
                  onClick={() => scrollCarouselToIndex(idx)}
                  className={`rounded-full transition-all duration-200 cursor-pointer ${
                    idx === activeImageIndex
                      ? "w-5 h-2 bg-white shadow-md"
                      : "w-2 h-2 bg-white/50 hover:bg-white/80"
                  }`}
                  aria-label={`Go to image ${idx + 1}`}
                />
              ))}
            </div>

            {/* Counter + Expand (bottom-right) */}
            <div className="absolute bottom-3.5 right-3.5 z-20">
              <button
                onClick={() => setIsLightboxOpen(true)}
                className="w-8 h-8 rounded-full bg-black/70 text-white flex items-center justify-center transition-transform active:scale-95 cursor-pointer"
                aria-label="Expand image fullscreen"
              >
                <Maximize2 size={13} />
              </button>
            </div>
          </div>

          {/* ─── DESKTOP / TABLET LAYOUT (hidden on mobile) ─── */}
          <div className="hidden md:flex flex-row gap-4">
            {/* Vertical Thumbnail Strip */}
            {imageList.length > 1 && (
              <div className="flex flex-col gap-3 overflow-y-auto max-h-[640px] w-20 lg:w-24 shrink-0 py-1 scrollbar-thin">
                {imageList.map((item, index) => {
                  const isSelected = item === currentActiveImage;
                  return (
                    <button
                      key={index}
                      onClick={() => handleThumbnailClick(item, index)}
                      className={`relative w-full h-28 rounded-xl overflow-hidden border-2 transition-all duration-200 shrink-0 cursor-pointer bg-stone-100 group ${
                        isSelected
                          ? "border-black shadow-md ring-2 ring-black/10 scale-[1.02]"
                          : "border-stone-200 hover:border-stone-400 opacity-75 hover:opacity-100"
                      }`}
                      aria-label={`View garment image ${index + 1}`}
                    >
                      <img
                        src={item}
                        alt={`Garment angle ${index + 1}`}
                        className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
                        loading="lazy"
                      />
                      {isSelected && (
                        <span className="absolute bottom-1.5 right-1.5 w-2 h-2 bg-black rounded-full ring-2 ring-white" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Main Large Visual Stage */}
            <div className="flex-1 relative rounded-3xl overflow-hidden bg-stone-100 border border-stone-200 shadow-xs group aspect-[4/5] flex items-center justify-center select-none">
              {/* Top-Left Floating Tag Cluster */}
              <div className="absolute top-4 left-4 z-20 flex flex-col items-start gap-1.5 pointer-events-none">
                {productData.bestseller && (
                  <BestSellerBadge />
                )}
              </div>

              {/* Top-Right Action Badges (Discount & Wishlist) */}
              <div className="absolute top-4 right-4 z-20 flex items-center gap-2">
                {displayDiscount > 0 && (
                  <span className="bg-[#d85b3f] text-white text-[11px] font-black tracking-wider px-3 py-1 rounded-full shadow-md">
                    Save {displayDiscount}%
                  </span>
                )}
                <button
                  onClick={(e) => {
                    e.preventDefault();
                    toggleWishlist(productData._id || productData.id);
                  }}
                  className={`w-10 h-10 rounded-full flex items-center justify-center transition-all backdrop-blur-md border shadow-sm cursor-pointer ${
                    isWishlisted
                      ? "bg-[#d85b3f] text-white border-[#d85b3f] scale-105"
                      : "bg-white/90 text-gray-800 border-stone-200 hover:bg-white hover:scale-105"
                  }`}
                  aria-label="Save to wishlist"
                >
                  <Heart size={18} fill={isWishlisted ? "currentColor" : "none"} strokeWidth={2} />
                </button>
              </div>

              {/* Main Interactive Stage Photo with Hover Zoom */}
              <div
                className="w-full h-full relative cursor-crosshair overflow-hidden"
                onMouseEnter={() => setIsZoomed(true)}
                onMouseLeave={() => setIsZoomed(false)}
                onMouseMove={handleMouseMove}
                onClick={() => setIsLightboxOpen(true)}
              >
                <img
                  src={currentActiveImage}
                  alt={productData.name}
                  className={`w-full h-full object-cover object-center transition-opacity duration-300 ${
                    isImageTransitioning ? "opacity-30" : "opacity-100"
                  } ${isZoomed ? "opacity-0" : "opacity-100"}`}
                />

                {/* High-res zoom container */}
                {isZoomed && (
                  <div
                    className="absolute inset-0 bg-no-repeat bg-stone-100 pointer-events-none"
                    style={{
                      backgroundImage: `url(${currentActiveImage})`,
                      backgroundPosition: `${zoomPosition.x}% ${zoomPosition.y}%`,
                      backgroundSize: "220%",
                    }}
                  />
                )}
              </div>

              {/* Out of Stock Overlay Banner */}
              {isOutOfStock && (
                <div className="absolute inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center z-30 pointer-events-none">
                  <div className="bg-white text-black font-black text-sm px-6 py-3 rounded-2xl shadow-2xl uppercase tracking-widest border border-stone-300">
                    Sold Out / Out of Stock
                  </div>
                </div>
              )}

              {/* Floating Navigation Arrows (hover reveal) */}
              {imageList.length > 1 && (
                <>
                  <button
                    onClick={handlePrevImage}
                    className="absolute left-3 top-1/2 -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-white/80 hover:bg-white text-black border border-stone-200 shadow-md flex items-center justify-center opacity-0 group-hover:opacity-100 transition-all duration-200 cursor-pointer hover:scale-110"
                    aria-label="Previous image"
                  >
                    <ChevronLeft size={18} strokeWidth={2.5} />
                  </button>
                  <button
                    onClick={handleNextImage}
                    className="absolute right-3 top-1/2 -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-white/80 hover:bg-white text-black border border-stone-200 shadow-md flex items-center justify-center opacity-0 group-hover:opacity-100 transition-all duration-200 cursor-pointer hover:scale-110"
                    aria-label="Next image"
                  >
                    <ChevronRight size={18} strokeWidth={2.5} />
                  </button>
                </>
              )}

              {/* Fullscreen Expand Trigger & Image Count Indicator */}
              <div className="absolute bottom-3.5 right-3.5 z-20 flex items-center gap-2">
                <span className="bg-black/75 backdrop-blur-md text-white text-[11px] font-bold px-2.5 py-1 rounded-full tracking-wider">
                  {activeImageIndex + 1} / {imageList.length}
                </span>
                <button
                  onClick={() => setIsLightboxOpen(true)}
                  className="w-8 h-8 rounded-full bg-white/90 hover:bg-white text-black border border-stone-200 shadow-sm flex items-center justify-center transition-transform hover:scale-105 cursor-pointer"
                  aria-label="Expand image fullscreen"
                >
                  <Maximize2 size={14} />
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* ================= RIGHT COLUMN: DETAILS & ACTIONS ================= */}
        <div className="min-w-0 lg:col-span-5 flex flex-col space-y-6 lg:sticky lg:top-24">
          {/* Header & Title */}
          <div>
            <div className="flex items-center gap-2 mb-2 flex-wrap">
              {productData.category && (
                <span className="text-[11px] font-bold uppercase tracking-widest text-[#d85b3f] bg-[#d85b3f]/10 px-2.5 py-0.5 rounded-md">
                  {productData.category}
                </span>
              )}
              {productData.subCategory && (
                <span className="text-[11px] font-semibold text-gray-500 bg-stone-100 px-2.5 py-0.5 rounded-md">
                  {productData.subCategory}
                </span>
              )}
              {productData.tier && (
                <span className="rounded-md border border-stone-300 bg-stone-50 px-2.5 py-0.5 text-[11px] font-bold text-gray-800">
                  Tier {productData.tier}
                </span>
              )}
              {(productData.collections || []).map((collection) => (
                <Link
                  key={collection.id}
                  to={`/collections/${collection.slug}`}
                  className="rounded-md border border-[var(--line)] bg-white px-2.5 py-0.5 text-[11px] font-semibold text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)]"
                >
                  {collection.name}
                </Link>
              ))}
              {Boolean(productData.isUnisex || productData.unisex) && (
                <span className="text-[11px] font-bold uppercase tracking-widest text-indigo-700 bg-indigo-50 border border-indigo-200/80 px-2.5 py-0.5 rounded-md flex items-center gap-1">
                  <span>Unisex</span>
                  <span>⚧</span>
                </span>
              )}
            </div>

            <h1 className="break-words text-2xl sm:text-3xl font-extrabold text-gray-900 tracking-tight leading-snug">
              {productData.name}
            </h1>

            {/* Rating Summary & Quick Review Link */}
            <div className="flex items-center gap-2 mt-2.5">
              <div className="flex items-center gap-0.5">
                {renderTopStars(reviewStats.averageRating)}
              </div>
              <span className="text-sm font-bold text-gray-900">
                {reviewStats.averageRating > 0
                  ? reviewStats.averageRating.toFixed(1)
                  : "5.0"}
              </span>
              <span className="text-gray-300">•</span>
              <button
                onClick={() => {
                  setActiveTab("reviews");
                  const el = document.getElementById("product-tabs-section");
                  if (el) el.scrollIntoView({ behavior: "smooth" });
                }}
                className="text-xs font-semibold text-gray-600 hover:text-black underline underline-offset-4 cursor-pointer"
              >
                {reviewStats.totalReviews}{" "}
                {reviewStats.totalReviews === 1 ? "review" : "reviews"}
              </button>
            </div>
          </div>

          {/* Pricing Highlight Card */}
          <div className="p-4 sm:p-5 rounded-2xl bg-white border border-stone-200/90 shadow-2xs">
            <div className="flex items-baseline gap-3 flex-wrap">
              <span className="text-3xl sm:text-4xl font-extrabold text-gray-900 tracking-tight">
                {currency}
                {finalPrice.toLocaleString()}
              </span>
              {productData.discount > 0 && (
                <span className="text-lg text-gray-400 line-through font-medium">
                  {currency}
                  {productData.price.toLocaleString()}
                </span>
              )}
            </div>
            {priceLocation && variantPriceStatus === "error" && <p className="mt-2 text-[11px] text-amber-700">Location price preview is unavailable; checkout will verify the final price.</p>}
          </div>

          <hr className="border-stone-200" />

          {/* ================= VARIETY 1: COLOR SWATCHES ================= */}
          {productColorNames.length > 1 && (
            <div className="space-y-3">
              <div className="flex justify-between items-center">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-black uppercase tracking-wider text-gray-900">
                    Color:
                  </span>
                  <span className="text-xs font-bold text-gray-800 bg-stone-100 px-2.5 py-0.5 rounded-md">
                    {color || "Select color"}
                  </span>
                </div>
                <span className="text-[11px] text-gray-400">
                  {productColorNames.length} shades
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                {productColorNames.map((colorName, idx) => {
                  const isSelected =
                    (color || "").toLowerCase() === colorName.toLowerCase();
                  const hex = getColorHex(colorName);

                  const colorStock = hasVariants
                    ? parsedVariants
                        .filter(
                          (v) =>
                            (v.color || "").trim().toLowerCase() ===
                            colorName.trim().toLowerCase()
                        )
                        .reduce(
                          (s, v) => s + Math.max(0, Number(v.quantity || 0)),
                          0
                        )
                    : totalProductStock;
                  const isSoldOut = colorStock <= 0;

                  return (
                    <button
                      key={idx}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => handleSelectColor(colorName)}
                      className={`product-variant-option group relative flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold border transition-all duration-150 cursor-pointer ${
                        isSelected
                          ? "border-black bg-black text-white shadow-sm scale-105 ring-2 ring-black/10"
                          : isSoldOut
                          ? "border-stone-200 bg-stone-50 text-gray-400 opacity-60 hover:opacity-100"
                          : "border-stone-300 bg-white text-gray-800 hover:border-black hover:bg-stone-50"
                      } ${isSoldOut ? "product-variant-sold-out" : ""}`}
                      title={`${colorName}${isSoldOut ? " (Sold Out)" : ""}`}
                    >
                      {hex && (
                        <span
                          className={`w-3.5 h-3.5 rounded-full border shadow-2xs shrink-0 ${
                            isSelected ? "border-white" : "border-black/20"
                          }`}
                          style={{ backgroundColor: hex }}
                        />
                      )}
                      <span>{colorName}</span>
                      {isSoldOut && (
                        <span className="text-[10px] text-red-500 font-normal">
                          (Out)
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* ================= VARIETY 2: SIZE TILES ================= */}
          {productData.sizes && productData.sizes.length > 0 && (
            <div className="space-y-3">
              <div className="flex justify-between items-center">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-black uppercase tracking-wider text-gray-900">
                    Size:
                  </span>
                  <span className="text-xs font-bold text-gray-800 bg-stone-100 px-2.5 py-0.5 rounded-md">
                    {size || "Select size"}
                  </span>
                </div>
                {sizeChart && (
                  <button
                    type="button"
                    onClick={() => setIsSizeGuideOpen(true)}
                    className="text-xs font-semibold text-gray-700 hover:text-black flex items-center gap-1 underline underline-offset-4 cursor-pointer"
                  >
                    <Ruler size={13} />
                    <span>Size Chart</span>
                  </button>
                )}
              </div>

              <div className="grid grid-cols-4 sm:grid-cols-6 gap-2.5">
                {productData.sizes.map((sz, idx) => {
                  const isSelected =
                    (size || "").toLowerCase() === sz.toLowerCase();
                  const sizeStock = hasVariants
                    ? parsedVariants
                        .filter(
                          (v) =>
                            (v.size || "").trim().toLowerCase() ===
                              sz.trim().toLowerCase() &&
                            (!color ||
                              (v.color || "").trim().toLowerCase() ===
                                color.trim().toLowerCase())
                        )
                        .reduce(
                          (s, v) => s + Math.max(0, Number(v.quantity || 0)),
                          0
                        )
                    : totalProductStock;
                  const isSoldOut = sizeStock <= 0;

                  return (
                    <button
                      key={idx}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => handleSelectSize(sz)}
                      className={`product-variant-option relative py-3 rounded-xl text-xs font-extrabold border-2 text-center transition-all duration-150 cursor-pointer flex flex-col items-center justify-center gap-0.5 ${
                        isSelected
                          ? "border-black bg-black text-white shadow-md ring-2 ring-black/10 scale-102"
                          : isSoldOut
                          ? "border-stone-200 bg-stone-100/60 text-gray-400 cursor-pointer hover:border-stone-300"
                          : "border-stone-200 bg-white text-gray-800 hover:border-black hover:bg-stone-50"
                      } ${isSoldOut ? "product-variant-sold-out" : ""}`}
                    >
                      <span className={isSoldOut && !isSelected ? "line-through text-gray-400" : ""}>
                        {sz}
                      </span>
                      {isSoldOut ? (
                        <span className="text-[9px] font-bold text-red-500 uppercase">
                          Out
                        </span>
                      ) : sizeStock <= 3 ? (
                        <span className="text-[9px] font-bold text-amber-600">
                          {sizeStock} left
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* ================= STOCK STATUS & NOTIFICATION ================= */}
          <div>
            {isOutOfStock ? (
              <div className="p-3 bg-red-50 border border-red-200 rounded-xl flex items-center gap-2 text-xs font-bold text-red-700">
                <span className="w-2 h-2 rounded-full bg-red-500 animate-ping"></span>
                <span>
                  Currently out of stock for this{" "}
                  {productColorNames.length <= 1 ? "size" : "size/color combination"}.
                </span>
              </div>
            ) : showLowStock ? (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl flex items-center gap-2 text-xs font-bold text-amber-900">
                <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></span>
                <span>
                  {isReallyLowStock ? (
                    <>
                      Low in stock. Only {currentVariantStock} item
                      {currentVariantStock > 1 ? "s" : ""} left.
                    </>
                  ) : (
                    "Low in stock."
                  )}
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-2 text-xs font-semibold text-emerald-700">
                <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
                <span>In Stock & Ready for Immediate Dispatch</span>
              </div>
            )}
          </div>

          {/* ================= ADD TO CART & QUANTITY ACTION BAR ================= */}
          <div ref={mainActionRef} className="space-y-3 pt-1">
            <div className="flex items-stretch gap-3">
              {/* Stepper Quantity */}
              <div className="flex items-center justify-between border-2 border-stone-200 rounded-2xl bg-white px-2 py-1 shrink-0 min-w-[110px]">
                <button
                  type="button"
                  disabled={quantity <= 1 || isOutOfStock}
                  onClick={() => handleQuantityStep("dec")}
                  className="w-8 h-8 flex items-center justify-center font-bold text-base text-gray-700 hover:text-black disabled:opacity-30 cursor-pointer rounded-lg hover:bg-stone-100 active:scale-95"
                  aria-label="Decrease quantity"
                >
                  −
                </button>
                <span className="font-extrabold text-sm text-gray-900 px-2 select-none">
                  {quantity}
                </span>
                <button
                  type="button"
                  disabled={
                    isOutOfStock ||
                    (currentVariantStock > 0 && quantity >= currentVariantStock)
                  }
                  onClick={() => handleQuantityStep("inc")}
                  className="w-8 h-8 flex items-center justify-center font-bold text-base text-gray-700 hover:text-black disabled:opacity-30 cursor-pointer rounded-lg hover:bg-stone-100 active:scale-95"
                  aria-label="Increase quantity"
                >
                  +
                </button>
              </div>

              {/* Main Add to Cart Button */}
              <button
                type="button"
                disabled={isOutOfStock}
                onClick={handleAddToCart}
                className={`flex-1 py-4 px-6 rounded-2xl font-black text-xs sm:text-sm uppercase tracking-wider flex items-center justify-center gap-2.5 transition-all duration-200 cursor-pointer shadow-md active:scale-[0.98] ${
                  isOutOfStock
                    ? "bg-stone-200 text-gray-400 cursor-not-allowed shadow-none border border-stone-300"
                    : isAddedAnimation
                      ? "bg-status-success-text text-white shadow-sm"
                      : "bg-[var(--ink)] text-[var(--paper)] hover:bg-[var(--accent)] hover:text-[#161714] dark:bg-[var(--accent)] dark:text-[#161714] dark:hover:bg-[var(--accent-hover)] dark:hover:text-[#161714] hover:shadow-lift"
                }`}
              >
                {isAddedAnimation ? (
                  <>
                    <Check size={18} strokeWidth={3} className="animate-bounce" />
                    <span>Added to Bag!</span>
                  </>
                ) : (
                  <>
                    <ShoppingBag size={18} strokeWidth={2.2} />
                    <span>{isOutOfStock ? "Out of Stock" : "Add to Bag"}</span>
                  </>
                )}
              </button>
            </div>

            {/* Quick Buy Now Button */}
            {!isOutOfStock && (
              <button
                type="button"
                onClick={handleBuyNow}
                className="buy-now-button w-full py-3.5 px-6 rounded-2xl font-bold text-xs uppercase tracking-wider border-2 border-black text-black bg-white hover:bg-black hover:text-white transition-all duration-200 cursor-pointer flex items-center justify-center gap-2 active:scale-[0.98]"
              >
                <Zap size={16} fill="currentColor" />
                <span>Buy Now with 1-Click</span>
              </button>
            )}
          </div>

        </div>
      </div>

      {/* ================= BOTTOM CONTENT: TABS / SPECS / REVIEWS ================= */}
      <div id="product-tabs-section" className="mt-12 min-w-0 sm:mt-20">
        <div className="mb-4 grid grid-cols-1 gap-2 rounded-2xl border border-stone-200 bg-stone-50 p-2 md:mb-0 md:flex md:rounded-none md:border-0 md:border-b md:bg-transparent md:p-0">
          <button
            onClick={() => setActiveTab("reviews")}
            aria-pressed={activeTab === "reviews"}
            className={`group flex min-h-[68px] w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-all md:min-h-0 md:w-auto md:justify-center md:gap-2 md:rounded-none md:border-x-0 md:border-t-0 md:border-b-2 md:px-6 md:py-4 md:text-center lg:px-8 ${
              activeTab === "reviews"
                ? "border-[var(--accent)] bg-white text-[var(--ink)] shadow-sm md:border-black md:bg-white md:shadow-2xs"
                : "border-stone-200 bg-white text-gray-600 hover:border-stone-300 hover:text-black md:border-transparent md:bg-stone-50 md:text-gray-500"
            }`}
          >
            <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-full md:hidden ${activeTab === "reviews" ? "bg-[var(--accent)]/10 text-[var(--accent)]" : "bg-stone-100 text-gray-500"}`}>
              <MessageCircle size={19} strokeWidth={2} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-bold md:text-xs md:font-extrabold md:uppercase md:tracking-wider">
                Customer Reviews
              </span>
              <span className="mt-0.5 block text-xs font-normal text-gray-500 md:hidden">
                Read ratings and customer feedback
              </span>
            </span>
            <span
              className={`rounded-full px-2.5 py-1 text-xs font-black ${
                activeTab === "reviews"
                  ? "bg-[var(--accent)] text-white md:bg-black"
                  : "bg-stone-200 text-gray-700"
              }`}
            >
              {reviewStats.totalReviews}
            </span>
            <ChevronDown
              size={18}
              className={`shrink-0 text-gray-400 transition-transform md:hidden ${activeTab === "reviews" ? "rotate-180" : ""}`}
            />
          </button>

          <button
            onClick={() => setActiveTab("description")}
            aria-pressed={activeTab === "description"}
            className={`group flex min-h-[68px] w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-all md:min-h-0 md:w-auto md:justify-center md:gap-2 md:rounded-none md:border-x-0 md:border-t-0 md:border-b-2 md:px-6 md:py-4 md:text-center lg:px-8 ${
              activeTab === "description"
                ? "border-[var(--accent)] bg-white text-[var(--ink)] shadow-sm md:border-black md:bg-white md:shadow-2xs"
                : "border-stone-200 bg-white text-gray-600 hover:border-stone-300 hover:text-black md:border-transparent md:bg-stone-50 md:text-gray-500"
            }`}
          >
            <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-full md:hidden ${activeTab === "description" ? "bg-[var(--accent)]/10 text-[var(--accent)]" : "bg-stone-100 text-gray-500"}`}>
              <BookOpen size={19} strokeWidth={2} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-bold md:text-xs md:font-extrabold md:uppercase md:tracking-wider">
                Garment Story &amp; Description
              </span>
              <span className="mt-0.5 block text-xs font-normal text-gray-500 md:hidden">
                Learn more about this product
              </span>
            </span>
            <ChevronDown
              size={18}
              className={`shrink-0 text-gray-400 transition-transform md:hidden ${activeTab === "description" ? "rotate-180" : ""}`}
            />
          </button>

          <button
            onClick={() => setActiveTab("details")}
            aria-pressed={activeTab === "details"}
            className={`group flex min-h-[68px] w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-all md:min-h-0 md:w-auto md:justify-center md:gap-2 md:rounded-none md:border-x-0 md:border-t-0 md:border-b-2 md:px-6 md:py-4 md:text-center lg:px-8 ${
              activeTab === "details"
                ? "border-[var(--accent)] bg-white text-[var(--ink)] shadow-sm md:border-black md:bg-white md:shadow-2xs"
                : "border-stone-200 bg-white text-gray-600 hover:border-stone-300 hover:text-black md:border-transparent md:bg-stone-50 md:text-gray-500"
            }`}
          >
            <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-full md:hidden ${activeTab === "details" ? "bg-[var(--accent)]/10 text-[var(--accent)]" : "bg-stone-100 text-gray-500"}`}>
              <Shirt size={19} strokeWidth={2} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-bold md:text-xs md:font-extrabold md:uppercase md:tracking-wider">
                Fabric, Care &amp; Shipping
              </span>
              <span className="mt-0.5 block text-xs font-normal text-gray-500 md:hidden">
                Material, washing and delivery details
              </span>
            </span>
            <ChevronDown
              size={18}
              className={`shrink-0 text-gray-400 transition-transform md:hidden ${activeTab === "details" ? "rotate-180" : ""}`}
            />
          </button>
        </div>

        {activeTab === "description" && (
          (() => {
            let descriptionSections = { about: productData.description || "" };
            const pros = getProductPoints(productData.pros);
            const cons = getProductPoints(productData.cons);
            if (typeof productData.description === "string" && productData.description.trim().startsWith("{")) {
              try {
                descriptionSections = JSON.parse(productData.description);
              } catch {
                // Preserve the original description if legacy JSON is malformed.
              }
            }

            return (
              <div className="mt-3 min-w-0 break-words rounded-2xl border border-stone-200 bg-white p-4 sm:p-10 md:mt-0 md:rounded-b-3xl md:rounded-t-none md:border-t-0 space-y-6">
                <h3 className="text-lg font-bold text-gray-900">
                  About {productData.name}
                </h3>
                <StructuredDescriptionContent
                  content={descriptionSections.about}
                />
                {(pros.length > 0 || cons.length > 0) && (
                  <div className="overflow-x-auto rounded-xl border border-stone-200">
                    <table className="w-full table-fixed border-collapse text-left text-sm">
                      <caption className="sr-only">Garment pros and cons</caption>
                      <thead>
                        <tr className="bg-stone-50">
                          <th scope="col" className="w-1/2 border-b border-r border-stone-200 p-3 font-bold text-emerald-800 sm:p-4">Pros</th>
                          <th scope="col" className="w-1/2 border-b border-stone-200 p-3 font-bold text-amber-800 sm:p-4">Cons</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td className="border-r border-stone-200 p-3 align-top text-gray-700 sm:p-4">
                            {pros.length ? (
                              <ul className="list-inside list-disc space-y-1 break-words">
                                {pros.map((point, index) => <li key={`${point}-${index}`}>{point}</li>)}
                              </ul>
                            ) : <span className="text-gray-400">Not listed</span>}
                          </td>
                          <td className="p-3 align-top text-gray-700 sm:p-4">
                            {cons.length ? (
                              <ul className="list-inside list-disc space-y-1 break-words">
                                {cons.map((point, index) => <li key={`${point}-${index}`}>{point}</li>)}
                              </ul>
                            ) : <span className="text-gray-400">Not listed</span>}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })()
        )}

        {activeTab === "details" && (
          (() => {
            let customFabricCare = "";
            if (typeof productData.description === "string" && productData.description.trim().startsWith("{")) {
              try {
                const parsed = JSON.parse(productData.description);
                customFabricCare = parsed.fabricCare || "";
              } catch {
                // Keep the default fabric description for malformed legacy JSON.
              }
            }

            return (
              <div className="mt-3 min-w-0 break-words rounded-2xl border border-stone-200 bg-white p-4 sm:p-10 md:mt-0 md:rounded-b-3xl md:rounded-t-none md:border-t-0 space-y-6">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                  <div className="space-y-2">
                    <h4 className="text-xs font-black uppercase tracking-wider text-gray-900">
                      🧵 Fabric &amp; Material
                    </h4>
                    <StructuredDescriptionContent
                      content={customFabricCare}
                      fallback="100% Super-Combed Ring Spun Heavyweight Cotton (220-240 GSM). Preshrunk fabric for true-to-size wear."
                    />
                  </div>
                  <div className="space-y-2">
                    <h4 className="text-xs font-black uppercase tracking-wider text-gray-900">
                      🧼 Wash &amp; Garment Care
                    </h4>
                    <ul className="text-xs text-gray-600 space-y-1 list-disc list-inside">
                      <li>Machine wash cold with like colors</li>
                      <li>Do not bleach or dry clean</li>
                      <li>Tumble dry low or hang in shade</li>
                      <li>Iron inside-out on low heat</li>
                    </ul>
                  </div>
                  <div className="space-y-2">
                    <h4 className="text-xs font-black uppercase tracking-wider text-gray-900">
                      🚚 Delivery &amp; Cash on Delivery
                    </h4>
                    <p className="text-xs text-gray-600 leading-relaxed">
                      Dispatched from Kathmandu within 24 hours. Inside Valley delivered in 1-2 days; all other major districts within 3-4 days. Cash on delivery accepted.
                    </p>
                  </div>
                </div>
                <div className="rounded-xl border border-stone-200 bg-stone-50 p-4">
                  <h4 className="text-xs font-black uppercase tracking-wider text-gray-900">
                    Return &amp; Exchange Period
                  </h4>
                  <p className="mt-1 text-xs leading-relaxed text-gray-600">
                    {productData.returnExchangeWindowDays !== undefined &&
                    productData.returnExchangeWindowDays !== null &&
                    Number.isInteger(Number(productData.returnExchangeWindowDays)) &&
                    Number(productData.returnExchangeWindowDays) >= 0 &&
                    Number(productData.returnExchangeWindowDays) <= 365
                      ? Number(productData.returnExchangeWindowDays) > 0
                        ? `Customer return or exchange requests are accepted within ${Number(productData.returnExchangeWindowDays)} days of confirmed delivery.`
                        : "Customer return and exchange requests are not available for this product."
                      : "Check your order history for this product's return and exchange eligibility."}
                  </p>
                </div>
              </div>
            );
          })()
        )}
        {activeTab === "reviews" && (
          <div className="mt-3 min-w-0 rounded-2xl border border-stone-200 bg-white p-4 sm:p-8 md:mt-0 md:rounded-b-3xl md:rounded-t-none md:border-t-0">
            <ReviewSection
              productId={productData._id || productData.id}
              productName={productData.name}
              onStatsUpdate={(newStats) => setReviewStats(newStats)}
            />
          </div>
        )}
      </div>

      {/* ================= RELATED PRODUCTS ================= */}
      <RelatedProducts
        category={productData.category}
        categories={productData.categories}
        subCategory={productData.subCategory}
        currentId={productData._id || productData.id}
      />

      {/* ================= STICKY MOBILE BOTTOM BAR ================= */}
      {showStickyBar && (
        <div className="product-sticky-bar fixed bottom-0 left-0 right-0 z-40 flex items-center justify-between gap-3 border-t border-[var(--line)] bg-[var(--paper)]/95 px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] shadow-floating-bar backdrop-blur-md animate-slide-up lg:hidden">
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src={currentActiveImage}
              alt={productData.name}
              className="w-11 h-11 rounded-lg object-cover bg-stone-100 border border-stone-200 shrink-0"
            />
            <div className="min-w-0">
              <p className="text-xs font-bold text-gray-900 truncate">
                {productData.name}
              </p>
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-extrabold text-[#d85b3f]">
                  {currency}
                  {finalPrice.toLocaleString()}
                </span>
                {size && (
                  <span className="text-[10px] bg-stone-100 px-1.5 py-0.5 rounded font-bold text-gray-600">
                    {size}
                  </span>
                )}
              </div>
            </div>
          </div>

          <button
            type="button"
            disabled={isOutOfStock}
            onClick={handleAddToCart}
            className={`flex min-h-11 shrink-0 items-center gap-1.5 px-5 py-2.5 text-xs font-bold uppercase tracking-wider transition-colors ${
              isOutOfStock
                ? "cursor-not-allowed bg-stone-200 text-gray-500"
                : "bg-[var(--ink)] text-white hover:bg-[var(--accent)]"
            }`}
          >
            <ShoppingBag size={14} />
            <span>{isOutOfStock ? "Out" : "Add to Bag"}</span>
          </button>
        </div>
      )}

      {/* ================= SIZE GUIDE MODAL ================= */}
      {isSizeGuideOpen && sizeChart && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-fade-in">
          <div className="bg-white rounded-3xl max-w-lg w-full p-6 sm:p-8 shadow-2xl relative border border-stone-200 animate-scale-up">
            <button
              onClick={() => setIsSizeGuideOpen(false)}
              className="absolute top-5 right-5 w-8 h-8 rounded-full bg-stone-100 hover:bg-stone-200 flex items-center justify-center text-gray-700 cursor-pointer"
              aria-label="Close size guide"
            >
              <X size={18} />
            </button>

            <div className="flex items-center gap-2 mb-1 text-gray-900">
              <Ruler size={20} className="text-[#d85b3f]" />
              <h3 className="text-lg font-black uppercase tracking-tight">
                {sizeChart.title}
              </h3>
            </div>
            {sizeChart.subtitle && (
              <p className="text-xs text-gray-500 mb-6 whitespace-pre-line">{sizeChart.subtitle}</p>
            )}

            {sizeChart.headers.length > 0 && (
              <div className="overflow-x-auto rounded-xl border border-stone-200 mb-6">
                <table className="w-full text-left text-xs">
                  <thead className="bg-stone-100 text-gray-900 font-bold border-b border-stone-200">
                    <tr>
                      {sizeChart.headers.map((header, index) => (
                        <th key={`${header}-${index}`} className="py-2.5 px-3 whitespace-nowrap">{header}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100 text-gray-700">
                    {sizeChart.rows.map((row, rowIndex) => (
                      <tr key={rowIndex} className={rowIndex % 2 ? "bg-stone-50/50" : ""}>
                        {sizeChart.headers.map((_, columnIndex) => (
                          <td key={columnIndex} className={`py-2 px-3 ${columnIndex === 0 ? "font-bold text-gray-900" : ""}`}>
                            {row[columnIndex] || "—"}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {sizeChart.fitTip && (
              <div className="p-3.5 bg-stone-50 rounded-2xl border border-stone-200/80 text-xs text-gray-600 flex items-start gap-2.5">
                <Info size={16} className="text-[#d85b3f] shrink-0 mt-0.5" />
                <p className="whitespace-pre-line"><strong>Fit Tip:</strong> {sizeChart.fitTip}</p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ================= FULLSCREEN LIGHTBOX MODAL ================= */}
      {isLightboxOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/95 backdrop-blur-md p-4 animate-fade-in">
          <button
            onClick={() => setIsLightboxOpen(false)}
            className="absolute top-6 right-6 z-50 w-10 h-10 rounded-full bg-white/20 hover:bg-white text-white hover:text-black flex items-center justify-center transition-all cursor-pointer"
            aria-label="Close modal"
          >
            <X size={22} />
          </button>

          {imageList.length > 1 && (
            <>
              <button
                onClick={handlePrevImage}
                className="absolute left-6 top-1/2 -translate-y-1/2 z-50 w-12 h-12 rounded-full bg-white/20 hover:bg-white text-white hover:text-black flex items-center justify-center transition-all cursor-pointer"
                aria-label="Previous image"
              >
                <ChevronLeft size={24} />
              </button>
              <button
                onClick={handleNextImage}
                className="absolute right-6 top-1/2 -translate-y-1/2 z-50 w-12 h-12 rounded-full bg-white/20 hover:bg-white text-white hover:text-black flex items-center justify-center transition-all cursor-pointer"
                aria-label="Next image"
              >
                <ChevronRight size={24} />
              </button>
            </>
          )}

          <div className="max-w-4xl max-h-[88vh] flex flex-col items-center justify-center">
            <img
              src={currentActiveImage}
              alt={productData.name}
              className="max-h-[82vh] w-auto object-contain rounded-2xl shadow-2xl"
            />
            <p className="text-white/80 text-xs mt-3 font-semibold tracking-wider">
              {productData.name} — {activeImageIndex + 1} of {imageList.length}
            </p>
          </div>
        </div>
      )}
    </div>
    </>
  );
};

export default Product;
