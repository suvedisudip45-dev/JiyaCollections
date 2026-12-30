import { useContext, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ShopContext } from "../context/ShopContext";
import ProductItem from "../components/ProductItem";
import ProductComparison from "../components/ProductComparison";
import SeoHead from "../components/SeoHead";
import { cleanSeoText, getAbsoluteSiteUrl } from "../utils/seo";
import axios from "axios";
import { ChevronDown, Loader2 } from "lucide-react";

const Collection = () => {
  const { search, showSearch, backendUrl, currency } = useContext(ShopContext);
  const [searchParams, setSearchParams] = useSearchParams();
  const [selectedCompareProducts, setSelectedCompareProducts] = useState([]);
  const requestedCategory = searchParams.get("category") || "";
  const requestedSubcategory = searchParams.get("subcategory") || "";

  // Filters from URL
  const [category, setCategory] = useState([]);
  const [subCategory, setSubCategory] = useState([]);
  const [sortType, setSortType] = useState("relevant");
  const featuredFilter = searchParams.get("featured");
  const requestedTier = (searchParams.get("tier") || "").toUpperCase();
  const tierFilter = ["S", "A", "B"].includes(requestedTier) ? requestedTier : "all";

  // Metadata for subcategory / category banner & description
  const [subcategoryMeta, setSubcategoryMeta] = useState(null);
  const [isDescriptionExpanded, setIsDescriptionExpanded] = useState(false);

  // Pagination & Chunked Data State
  const [productsList, setProductsList] = useState([]);
  const [page, setPage] = useState(1);
  const [hasNextPage, setHasNextPage] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);

  const loadMoreRef = useRef(null);
  const isLoadingMoreRef = useRef(false);

  // Sync search params from URL
  useEffect(() => {
    setCategory(requestedCategory ? [requestedCategory] : []);
    setSubCategory(requestedSubcategory ? [requestedSubcategory] : []);
    setIsDescriptionExpanded(false);
    setSelectedCompareProducts([]);
  }, [requestedCategory, requestedSubcategory]);

  const toggleCompareProduct = (product) => {
    const productId = String(product?._id || product?.id || "");
    if (!productId) return;

    setSelectedCompareProducts((current) => {
      if (current.some((item) => String(item._id || item.id) === productId)) {
        return current.filter((item) => String(item._id || item.id) !== productId);
      }
      if (current.length >= 2) return current;
      return [...current, product];
    });
  };

  const removeCompareProduct = (productId) => {
    setSelectedCompareProducts((current) =>
      current.filter((item) => String(item._id || item.id) !== String(productId))
    );
  };

  // Fetch subcategory banner & description metadata
  useEffect(() => {
    if (!subCategory[0]) {
      setSubcategoryMeta(null);
      return;
    }
    axios
      .get(`${backendUrl}/api/subcategory/list`)
      .then((response) => {
        const list = response.data.subCategories || [];
        const match =
          list.find(
            (item) =>
              item.name.toLowerCase() === subCategory[0].toLowerCase() &&
              (!category[0] ||
                !item.category ||
                item.category.name.toLowerCase() === category[0].toLowerCase())
          ) || list.find((item) => item.name.toLowerCase() === subCategory[0].toLowerCase());
        setSubcategoryMeta(match || null);
      })
      .catch(() => setSubcategoryMeta(null));
  }, [backendUrl, subCategory, category]);

  // Fetch first chunk of products whenever filters change
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const fetchFirstChunk = async () => {
      setIsLoading(true);
      try {
        const params = new URLSearchParams();
        if (category[0]) params.set("category", category[0]);
        if (subCategory[0]) params.set("subcategory", subCategory[0]);
        if (featuredFilter) params.set("featured", featuredFilter);
        if (tierFilter !== "all") params.set("tier", tierFilter);
        params.set("page", "1");
        params.set("limit", "12");

        const response = await axios.get(`${backendUrl}/api/product/list?${params.toString()}`, {
          signal: controller.signal,
        });
        if (response.data.success) {
          const prods = response.data.products || [];
          if (active) {
            setProductsList(prods);
            setPage(1);
            setHasNextPage(Boolean(response.data.pagination?.hasNextPage));
          }
        } else {
          if (active) {
            setProductsList([]);
            setHasNextPage(false);
          }
        }
      } catch (error) {
        if (active && !axios.isCancel(error)) {
          console.error("Error fetching collection products:", error);
          setProductsList([]);
          setHasNextPage(false);
        }
      } finally {
        if (active) setIsLoading(false);
      }
    };

    void fetchFirstChunk();
    return () => {
      active = false;
      controller.abort();
    };
  }, [backendUrl, category, subCategory, featuredFilter, searchParams, tierFilter]);

  // Infinite Scroll IntersectionObserver to fetch next chunk dynamically
  useEffect(() => {
    if (!hasNextPage || isLoading || !loadMoreRef.current) return undefined;

    const controller = new AbortController();
    let active = true;
    isLoadingMoreRef.current = false;
    setIsLoadingMore(false);
    const observer = new IntersectionObserver(
      async ([entry]) => {
        if (!entry.isIntersecting || isLoadingMoreRef.current) return;
        isLoadingMoreRef.current = true;
        setIsLoadingMore(true);
        try {
          const nextPage = page + 1;
          const params = new URLSearchParams();
          if (category[0]) params.set("category", category[0]);
          if (subCategory[0]) params.set("subcategory", subCategory[0]);
          if (featuredFilter) params.set("featured", featuredFilter);
          if (tierFilter !== "all") params.set("tier", tierFilter);
          params.set("page", String(nextPage));
          params.set("limit", "12");

          const response = await axios.get(`${backendUrl}/api/product/list?${params.toString()}`, {
            signal: controller.signal,
          });
          if (response.data.success) {
            const newItems = response.data.products || [];
            if (active) {
              setProductsList((prev) => [...prev, ...newItems]);
              setPage(nextPage);
              setHasNextPage(Boolean(response.data.pagination?.hasNextPage));
            }
          }
        } catch (error) {
          if (active && !axios.isCancel(error)) {
            console.error("Error fetching next chunk of products:", error);
          }
        } finally {
          if (active) {
            isLoadingMoreRef.current = false;
            setIsLoadingMore(false);
          }
        }
      },
      { rootMargin: "350px" }
    );

    observer.observe(loadMoreRef.current);
    return () => {
      active = false;
      controller.abort();
      isLoadingMoreRef.current = false;
      observer.disconnect();
    };
  }, [backendUrl, category, subCategory, featuredFilter, tierFilter, hasNextPage, isLoading, page]);

  const handleTierFilterChange = (value) => {
    const nextParams = new URLSearchParams(searchParams);
    if (value === "all") {
      nextParams.delete("tier");
    } else {
      nextParams.set("tier", value);
    }
    setSearchParams(nextParams, { replace: true });
  };

  // Apply in-memory search and client-side sorting
  const getProcessedProducts = () => {
    let list = [...productsList];

    if (showSearch && search) {
      const q = search.toLowerCase().trim();
      list = list.filter((item) => {
        const matchName = item.name?.toLowerCase().includes(q);
        const matchSub = item.subCategory && item.subCategory.toLowerCase().includes(q);
        const matchCat = Array.isArray(item.categories)
          ? item.categories.some((c) => c.toLowerCase().includes(q))
          : typeof item.category === "string" && item.category.toLowerCase().includes(q);
        return matchName || matchSub || matchCat;
      });
    }

    switch (sortType) {
      case "low-high":
        return list.sort((a, b) => a.price - b.price);
      case "high-low":
        return list.sort((a, b) => b.price - a.price);
      case "newest":
        return list.sort((a, b) => Number(b.date || 0) - Number(a.date || 0));
      case "top-rated":
        return list.sort((a, b) => {
          const rA = Number(a.rating || 0);
          const rB = Number(b.rating || 0);
          if (rB !== rA) return rB - rA;
          return (b.reviewCount || 0) - (a.reviewCount || 0);
        });
      default:
        return list;
    }
  };

  const displayedProducts = getProcessedProducts();
  const activeCategory = subCategory[0] || category[0] || "";
  const formatCategoryName = (value) => {
    if (value.toLowerCase() === "men") return "Men's";
    if (value.toLowerCase() === "women") return "Women's";
    return value;
  };
  const seoCategoryName = [category[0], subCategory[0]]
    .filter(Boolean)
    .map(formatCategoryName)
    .join(" ");
  const canonicalParams = new URLSearchParams();
  if (category[0]) canonicalParams.set("category", category[0]);
  if (subCategory[0]) canonicalParams.set("subcategory", subCategory[0]);
  if (featuredFilter) canonicalParams.set("featured", featuredFilter);
  const canonicalQuery = canonicalParams.toString();
  const canonicalPath = `/shop${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  const collectionTitle = subCategory[0] || category[0]
    ? `${seoCategoryName}${subCategory[0] ? "" : " Clothing"} in Nepal | Pokhara Threads`
    : featuredFilter === "new"
      ? "New Clothing Arrivals in Nepal | Pokhara Threads"
      : featuredFilter === "bestseller"
        ? "Best-Selling Clothing in Nepal | Pokhara Threads"
        : "Shop Contemporary Clothing in Nepal | Pokhara Threads";
  const collectionDescription = cleanSeoText(
    subCategory[0]
      ? `Shop ${seoCategoryName.toLowerCase()} at Pokhara Threads. Explore contemporary clothing and everyday essentials online in Nepal.`
      : category[0]
        ? `Explore ${seoCategoryName.toLowerCase()} clothing at Pokhara Threads. Shop contemporary styles and everyday essentials online in Nepal.`
      : featuredFilter === "new"
        ? "Discover the latest clothing arrivals at Pokhara Threads. Explore contemporary everyday styles for men and women in Nepal."
        : featuredFilter === "bestseller"
          ? "Shop popular clothing and everyday essentials at Pokhara Threads, a contemporary clothing store serving Nepal."
          : "Shop contemporary clothing, everyday essentials and streetwear-inspired styles for men and women at Pokhara Threads in Nepal."
  );
  const collectionStructuredData = displayedProducts.length
    ? {
        "@context": "https://schema.org",
        "@type": "ItemList",
        name: activeCategory || "Clothing collection",
        itemListElement: displayedProducts.slice(0, 20).map((product, index) => {
          const productId = product._id || product.id;
          return {
            "@type": "ListItem",
            position: index + 1,
            url: getAbsoluteSiteUrl(`/product/${encodeURIComponent(productId)}`),
            name: product.name,
          };
        }),
      }
    : null;

  // Subcategory or Category Banner Title
  const bannerTitle = subCategory[0]
    ? subCategory[0].toUpperCase()
    : category[0]
    ? category[0].toUpperCase()
    : featuredFilter === "new"
    ? "NEW ARRIVALS"
    : featuredFilter === "bestseller"
    ? "BEST SELLERS"
    : "ALL PRODUCTS";

  const descriptionText = subcategoryMeta?.description || "";

  const heroImage = subcategoryMeta?.image;

  const shouldTruncateDescription = descriptionText.length > 140;

  return (
    <div className={`mx-auto w-full max-w-[1440px] ${selectedCompareProducts.length ? "pb-32" : "pb-16"}`}>
      <SeoHead
        title={collectionTitle}
        description={collectionDescription}
        path={canonicalPath}
        image={heroImage || ""}
        structuredData={collectionStructuredData}
      />
      {/* --- HERO BANNER & BREADCRUMBS SECTION (BONKERS CORNER STYLE) --- */}
      <section className="relative w-full overflow-hidden bg-stone-200">
        {heroImage ? (
          <div className="relative h-[280px] sm:h-[380px] md:h-[460px] w-full overflow-hidden">
            <img
              src={heroImage}
              alt={bannerTitle}
              className="h-full w-full object-cover object-center"
            />
            {/* Dark Vignette Overlay */}
            <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/40 to-black/30" />

            {/* Breadcrumb over image */}
            <div className="absolute top-4 left-4 sm:left-8 z-10 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-widest text-white/90">
              <Link to="/" className="underline hover:text-white transition-colors">
                Home
              </Link>
              <span className="text-white/60">/</span>
              <Link to="/shop" className="underline hover:text-white transition-colors">
                Shop
              </Link>
              {category[0] && <><span className="text-white/60">/</span><Link to={`/shop?category=${encodeURIComponent(category[0])}`} className="underline hover:text-white transition-colors">{category[0]}</Link></>}
              {subCategory[0] && <><span className="text-white/60">/</span><span className="font-bold text-white">{subCategory[0]}</span></>}
            </div>

            {/* Centered Large Bold Title */}
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none px-4">
              <h1 className="text-3xl sm:text-5xl md:text-6xl font-black tracking-widest text-white text-center drop-shadow-md">
                {bannerTitle}
              </h1>
            </div>
          </div>
        ) : (
          <div className="relative py-6 px-4 sm:py-8 sm:px-8 border-b border-[var(--line)] bg-[var(--paper)] text-center">
            {/* Breadcrumb for text banner */}
            <div className="mb-2 flex items-center justify-center gap-1.5 text-[11px] font-semibold uppercase tracking-widest text-[var(--muted)]">
              <Link to="/" className="hover:text-[var(--ink)] underline transition-colors">
                Home
              </Link>
              <span>/</span>
              <Link to="/shop" className="hover:text-[var(--ink)] underline transition-colors">
                Shop
              </Link>
              {category[0] && <><span>/</span><Link to={`/shop?category=${encodeURIComponent(category[0])}`} className="underline hover:text-[var(--ink)]">{category[0]}</Link></>}
              {subCategory[0] && <><span>/</span><span className="font-bold text-[var(--ink)]">{subCategory[0]}</span></>}
            </div>

            <h1             className="font-display text-3xl font-bold uppercase tracking-[0.08em] text-[var(--ink)] sm:text-4xl md:text-5xl">
              {bannerTitle}
            </h1>
          </div>
        )}

        {/* Subcategory Description with "Read more" / "Read less" */}
        {descriptionText && (
          <div className="border-b border-[var(--line)] bg-[var(--paper)] px-4 py-4 sm:px-8">
            <div className="mx-auto max-w-4xl text-center">
              <p className="text-xs sm:text-sm leading-relaxed text-[var(--muted)]">
                {shouldTruncateDescription && !isDescriptionExpanded
                  ? `${descriptionText.slice(0, 130)}...`
                  : descriptionText}
                {shouldTruncateDescription && (
                  <button
                    type="button"
                    onClick={() => setIsDescriptionExpanded(!isDescriptionExpanded)}
                    className="ml-2 inline-block font-bold text-[var(--ink)] underline hover:text-[var(--accent)] text-xs uppercase tracking-wider cursor-pointer"
                  >
                    {isDescriptionExpanded ? "Read less" : "Read more"}
                  </button>
                )}
              </p>
            </div>
          </div>
        )}
      </section>

      <div className="sticky top-0 z-30 border-y border-[var(--line)] bg-[var(--paper)] px-4 py-3 shadow-[0_8px_24px_rgba(24,50,75,0.06)] backdrop-blur-md sm:px-8">
        <div className="mx-auto grid max-w-[1440px] grid-cols-1 gap-3 sm:grid-cols-2 sm:items-end">
          <label className="block w-full sm:max-w-[280px]">
            <span className="mb-1.5 block text-xs font-medium text-[var(--muted)]">Quality tier</span>
            <span className="relative block">
              <select
                aria-label="Filter products by quality tier"
                value={tierFilter}
                onChange={(event) => handleTierFilterChange(event.target.value)}
                className="!border-[var(--line)] !bg-[var(--white)] !text-[var(--ink)] h-10 w-full cursor-pointer appearance-none rounded-md border px-3 pr-9 text-sm outline-none transition-colors hover:border-[var(--muted)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15"
              >
                <option value="all">All tiers</option>
                <option value="S">S tier</option>
                <option value="A">A tier</option>
                <option value="B">B tier</option>
              </select>
              <ChevronDown
                size={15}
                aria-hidden="true"
                className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[var(--muted)]"
              />
            </span>
          </label>
          <label className="block w-full sm:max-w-[280px] sm:justify-self-end">
            <span className="mb-1.5 block text-xs font-medium text-[var(--muted)]">Sort by</span>
            <span className="relative block">
              <select
                aria-label="Sort products"
                value={sortType}
                onChange={(event) => setSortType(event.target.value)}
                className="!border-[var(--line)] !bg-[var(--white)] !text-[var(--ink)] h-10 w-full cursor-pointer appearance-none rounded-md border px-3 pr-9 text-sm outline-none transition-colors hover:border-[var(--muted)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)]/15"
              >
                <option value="relevant">Most relevant</option>
                <option value="newest">Newest arrivals</option>
                <option value="top-rated">Top rated</option>
                <option value="low-high">Price: Low to High</option>
                <option value="high-low">Price: High to Low</option>
              </select>
              <ChevronDown
                size={15}
                aria-hidden="true"
                className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[var(--muted)]"
              />
            </span>
          </label>
        </div>
      </div>

      <div className="px-4 pt-4 sm:px-8 sm:pt-6">
          {isLoading ? (
            <div className="grid grid-cols-2 gap-x-3 gap-y-8 sm:gap-x-5 md:grid-cols-3 lg:grid-cols-4 lg:gap-x-6">
              {[...Array(8)].map((_, i) => <div key={i} className="flex animate-pulse flex-col space-y-3"><div className="aspect-[3/4] w-full bg-stone-200" /><div className="h-4 w-3/4 bg-stone-200" /><div className="h-3 w-1/2 bg-stone-200" /></div>)}
            </div>
          ) : displayedProducts.length === 0 ? (
            <div className="py-20 text-center flex flex-col items-center justify-center">
              <p className="text-lg font-bold uppercase tracking-wider text-[var(--ink)]">
                {tierFilter === "all" ? "No products found" : `No ${tierFilter} tier products found`}
              </p>
              <p className="mt-1 max-w-sm text-xs text-[var(--muted)]">
                {tierFilter === "all"
                  ? "We couldn't find any items in this category yet."
                  : "Try another tier or choose all tiers to see more products."}
              </p>
              {tierFilter !== "all" && (
                <button
                  type="button"
                  onClick={() => handleTierFilterChange("all")}
                  className="mt-4 rounded-full border border-[var(--line)] bg-white px-4 py-2 text-[10px] font-bold uppercase tracking-[0.12em] text-[var(--ink)] transition-colors hover:border-[var(--ink)]"
                >
                  Clear tier filter
                </button>
              )}
              <Link to="/shop" className="mt-6 inline-flex min-h-11 items-center bg-[var(--ink)] px-6 py-2.5 text-xs font-bold uppercase tracking-wider text-white transition-colors hover:bg-[var(--accent)]">View All Products</Link>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-x-3 gap-y-8 sm:gap-x-5 md:grid-cols-3 lg:grid-cols-4 lg:gap-x-6">
              {displayedProducts.map((item, index) => {
                const itemId = String(item._id || item.id);
                const isSelectedForComparison = selectedCompareProducts.some(
                  (selected) => String(selected._id || selected.id) === itemId
                );
                return (
                  <ProductItem
                    key={`${itemId}-${index}`}
                    name={item.name}
                    id={itemId}
                    price={item.price}
                    image={item.image}
                    categoryImages={item.categoryImages}
                    audienceCategory={category[0]}
                    discount={item.discount}
                    stockStatus={item.stockStatus}
                    stockQuantity={item.stockQuantity ?? 0}
                    variants={item.variants}
                    rating={item.rating}
                    reviewCount={item.reviewCount}
                    newInStore={item.newInStore}
                    bestseller={item.bestseller}
                    tier={item.tier}
                    compareSelected={isSelectedForComparison}
                    compareDisabled={selectedCompareProducts.length >= 2}
                    onToggleCompare={() => toggleCompareProduct(item)}
                  />
                );
              })}
            </div>
          )}
          <div ref={loadMoreRef} className="flex min-h-24 items-center justify-center py-10 text-xs font-bold uppercase tracking-widest text-[var(--muted)]">
            {isLoadingMore ? <div className="flex items-center gap-2 text-[var(--ink)]"><Loader2 className="animate-spin" size={18} /><span>Loading more products...</span></div> : hasNextPage ? <span>Scroll down for more items</span> : displayedProducts.length > 0 ? <span className="w-full border-t border-[var(--line)] pt-4 text-center text-gray-400">End of category</span> : null}
          </div>
      </div>
      <ProductComparison
        selectedProducts={selectedCompareProducts}
        currency={currency}
        onRemoveProduct={removeCompareProduct}
        onClear={() => setSelectedCompareProducts([])}
      />
    </div>
  );
};

export default Collection;
