/* eslint-disable no-unused-vars */
/* eslint-disable react/prop-types */
import React, { useContext, useEffect, useMemo, useRef, useState } from "react";
import Hero from "../components/Hero";
import FestiveOfferSection from "../components/FestiveOfferSection";
import CategoryShowcase from "../components/CategoryShowcase";
import OurPolicy from "../components/OurPolicy";
import ProductRail from "../components/ProductRail";
import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { ShopContext } from "../context/ShopContext";
import { DEFAULT_STOREFRONT_CONTENT, getStorefrontName } from "../constants/storefrontContent";
import { assets, products as bundledProducts } from "../assets/assets";
import axios from "axios";
import SeoHead from "../components/SeoHead";
import { getAbsoluteSiteUrl } from "../utils/seo";
import useCarouselVisibility from "../hooks/useCarouselVisibility";
import {
  getCloudinaryDeliveryUrl,
  getCloudinaryImageSrcSet,
} from "../utils/cloudinaryDelivery";

const CATEGORY_IMAGE_INTERVAL = 10000;
const CATEGORY_IMAGE_TRANSITION = 700;
const CATEGORY_RAIL_INTERVAL = 3500;

const getProductCover = (product) => {
  const image = product?.image;
  if (Array.isArray(image)) {
    return image.find((url) => typeof url === "string" && url.trim()) || "";
  }
  return typeof image === "string" ? image : "";
};

const getCategorySpecificCover = (product, categoryKey) => {
  let categoryImages = product?.categoryImages;
  if (typeof categoryImages === "string") {
    try {
      categoryImages = JSON.parse(categoryImages);
    } catch {
      categoryImages = {};
    }
  }
  const cover = categoryImages?.[categoryKey]?.cover;
  return typeof cover === "string" ? cover : "";
};

const shuffleImages = (images) => {
  const shuffled = [...images];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const target = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[target]] = [shuffled[target], shuffled[index]];
  }
  return shuffled;
};

const getRecentCategoryImages = (products, categoryName) => {
  const categoryKey = categoryName.toLowerCase() === "women" ? "women" : "men";
  return shuffleImages(
    products
      .filter((product) =>
        String(product.category || "")
          .split(",")
          .some((category) => category.trim().toLowerCase() === categoryName.toLowerCase())
      )
      .sort((first, second) => Number(second.date || 0) - Number(first.date || 0))
      .map((product) =>
        getCategorySpecificCover(product, categoryKey) ||
        (categoryKey === "women" ? "" : getProductCover(product))
      )
      .filter(Boolean)
      .slice(0, 5)
  );
};

const CategoryImageCarousel = ({ images, imagePosition = "object-center" }) => {
  const {
    ref: carouselRef,
    isVisible: isCarouselVisible,
    hasBeenVisible,
  } = useCarouselVisibility();
  const [activeIndex, setActiveIndex] = useState(0);
  const [previousIndex, setPreviousIndex] = useState(null);
  const [isTransitioning, setIsTransitioning] = useState(false);
  const activeIndexRef = useRef(0);

  useEffect(() => {
    activeIndexRef.current = 0;
    setActiveIndex(0);
    setPreviousIndex(null);
    setIsTransitioning(false);
  }, [images]);

  useEffect(() => {
    if (
      images.length < 2 ||
      !isCarouselVisible ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) return undefined;

    let transitionFrame;
    let transitionTimeout;
    const interval = window.setInterval(() => {
      const currentIndex = activeIndexRef.current;
      const nextIndex = (currentIndex + 1) % images.length;
      activeIndexRef.current = nextIndex;
      setPreviousIndex(currentIndex);
      setActiveIndex(nextIndex);
      setIsTransitioning(false);
      transitionFrame = window.requestAnimationFrame(() => {
        setIsTransitioning(true);
      });
      transitionTimeout = window.setTimeout(() => {
        setPreviousIndex(null);
      }, CATEGORY_IMAGE_TRANSITION);
    }, CATEGORY_IMAGE_INTERVAL);

    return () => {
      window.clearInterval(interval);
      window.cancelAnimationFrame(transitionFrame);
      window.clearTimeout(transitionTimeout);
    };
  }, [images, isCarouselVisible]);

  const imageClassName =
    `absolute inset-0 h-full w-full object-cover ${imagePosition} transition-opacity duration-700 ease-in-out`;
  if (!images.length || !hasBeenVisible) {
    return (
      <div
        ref={carouselRef}
        aria-hidden="true"
        className="absolute inset-0 bg-stone-900"
      />
    );
  }

  const activeImage = images[activeIndex];
  const previousImage = previousIndex === null ? "" : images[previousIndex];
  const activeImageSrcSet = getCloudinaryImageSrcSet(activeImage, [480, 768, 1080]);
  const previousImageSrcSet = previousImage
    ? getCloudinaryImageSrcSet(previousImage, [480, 768, 1080])
    : "";

  return (
    <div ref={carouselRef} className="absolute inset-0">
      <img
        src={getCloudinaryDeliveryUrl(activeImage, { width: 768 })}
        srcSet={activeImageSrcSet || undefined}
        sizes="(max-width: 767px) 92vw, 50vw"
        alt=""
        aria-hidden="true"
        loading="lazy"
        className={`${imageClassName} ${
          previousIndex !== null && !isTransitioning ? "opacity-0" : "opacity-100"
        }`}
      />
      {previousIndex !== null && (
        <img
          src={getCloudinaryDeliveryUrl(previousImage, { width: 768 })}
          srcSet={previousImageSrcSet || undefined}
          sizes="(max-width: 767px) 92vw, 50vw"
          alt=""
          aria-hidden="true"
          loading="lazy"
          className={`${imageClassName} ${
            isTransitioning ? "opacity-0" : "opacity-100"
          }`}
        />
      )}
    </div>
  );
};

const Home = () => {
  const { products, backendUrl, storefrontContent } = useContext(ShopContext);
  const {
    ref: categoryRailRef,
    element: categoryRailElement,
    isVisible: isCategoryRailVisible,
  } = useCarouselVisibility();
  const storeName = getStorefrontName(storefrontContent);
  const [subcategories, setSubcategories] = useState([]);
  const [featuredCollections, setFeaturedCollections] = useState([]);
  const promoBanners = useMemo(() => {
    const configuredSlides = Array.isArray(storefrontContent?.heroCarousel)
      && storefrontContent.heroCarousel.length >= DEFAULT_STOREFRONT_CONTENT.heroCarousel.length
      && storefrontContent.heroCarousel.length <= DEFAULT_STOREFRONT_CONTENT.heroCarousel.length + 4
      ? storefrontContent.heroCarousel
      : DEFAULT_STOREFRONT_CONTENT.heroCarousel;
    const catalog = (products?.length ? products : bundledProducts)
      .filter((product) => getProductCover(product));
    const fallbacks = {
      "new-in-store": catalog.find((product) => product.newInStore) || catalog[0],
      "featured-product": catalog.find((product) => product.bestseller) || catalog[0],
    };

    return Object.fromEntries(
      ["new-in-store", "featured-product"].map((id) => {
        const slide = configuredSlides.find((item) => item.id === id);
        const image = slide?.image || getProductCover(fallbacks[id]) || assets.hero_img;
        return [
          id,
          {
            image,
            mobileImage: slide?.mobileImage || image,
            href: id === "new-in-store" ? "/shop?featured=new" : "/shop?featured=bestseller",
            bannerTitle: id === "new-in-store" ? "Explore New In" : "Explore Best Sellers",
            bannerActionLabel: "Shop now",
          },
        ];
      })
    );
  }, [products, storefrontContent?.heroCarousel]);
  const featuredProduct =
    products.find((product) => product.newInStore) || products[0] || null;
  const featuredImage = Array.isArray(featuredProduct?.image)
    ? featuredProduct.image[0] || ""
    : featuredProduct?.image || "";
  const homeDescription =
    `Discover contemporary men's and women's clothing in Nepal. Shop everyday essentials and streetwear-inspired styles at ${storeName}.`;
  const siteUrl = getAbsoluteSiteUrl("/");
  const homeStructuredData = [
    {
      "@context": "https://schema.org",
      "@type": "OnlineStore",
      "@id": `${siteUrl}#store`,
      name: storeName,
      url: siteUrl,
      ...(storefrontContent?.logoImage ? { logo: getAbsoluteSiteUrl(storefrontContent.logoImage) } : {}),
      description: homeDescription,
      areaServed: { "@type": "Country", name: "Nepal" },
      currenciesAccepted: "NPR",
    },
    {
      "@context": "https://schema.org",
      "@type": "WebSite",
      "@id": `${siteUrl}#website`,
      name: storeName,
      url: siteUrl,
      inLanguage: "en-NP",
      publisher: { "@id": `${siteUrl}#store` },
    },
  ];

  useEffect(() => {
    axios
      .get(`${backendUrl}/api/subcategory/list`)
      .then((res) => {
        if (res.data.success) {
          setSubcategories(res.data.subCategories || []);
        }
      })
      .catch(() => {});
  }, [backendUrl]);

  useEffect(() => {
    let active = true;
    axios.get(`${backendUrl}/api/storefront-collections`)
      .then((response) => {
        if (!response.data?.success) throw new Error(response.data?.message || "Unable to load collections.");
        if (active) {
          setFeaturedCollections((response.data.collections || [])
            .filter((collection) => collection.isFeatured)
            .slice(0, 3));
        }
      })
      .catch((error) => {
        console.error("Unable to load featured storefront collections:", error);
      });
    return () => {
      active = false;
    };
  }, [backendUrl]);

  const arrivals = [...products]
    .filter((item) => item.newInStore)
    .sort((a, b) => Number(b.date || 0) - Number(a.date || 0));
  const bestsellers = [...products]
    .filter((item) => item.bestseller)
    .sort((a, b) => Number(b.rating || 0) - Number(a.rating || 0));
  const fallbackArrivals = [...products].sort((a, b) => Number(b.date || 0) - Number(a.date || 0));

  const categoryTiles = useMemo(() => {
    const menImages = getRecentCategoryImages(products, "Men");
    const womenImages = getRecentCategoryImages(products, "Women");
    const menSub = subcategories.find(
      (subcategory) => subcategory.category?.name?.toLowerCase() === "men" && subcategory.image
    );
    return [
      {
        label: "Shop Men",
        subtitle: "Oversized Tees, Cargos & Street Layering",
        query: "Men",
        images: menImages.length
          ? menImages
          : [menSub?.image || assets.p_img11 || assets.hero_img],
      },
      {
        label: "Shop Women",
        subtitle: "Tanks, Fits, Crop Tees & Bottomwear",
        query: "Women",
        images: womenImages,
      },
    ];
  }, [products, subcategories]);

  useEffect(() => {
    const mobileQuery = window.matchMedia("(max-width: 767px)");
    const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (
      !mobileQuery.matches ||
      reducedMotionQuery.matches ||
      !isCategoryRailVisible
    ) return undefined;

    let activeIndex = 0;
    const interval = window.setInterval(() => {
      const rail = categoryRailElement;
      if (!rail) return;
      activeIndex = (activeIndex + 1) % 2;
      rail.scrollTo({
        left: activeIndex === 0 ? 0 : rail.scrollWidth - rail.clientWidth,
        behavior: "smooth",
      });
    }, CATEGORY_RAIL_INTERVAL);

    return () => window.clearInterval(interval);
  }, [categoryRailElement, isCategoryRailVisible]);

  return (
    <div className="home-page overflow-hidden">
      <SeoHead
        title={`${storeName} | Contemporary Clothing in Nepal`}
        description={homeDescription}
        path="/"
        image={featuredImage}
        structuredData={homeStructuredData}
      />
      <Hero />

      {/* --- CATEGORY SHOWCASE TILES --- */}
      <section className="home-category-showcase pb-2 sm:pb-3 lg:pb-4">
        <div
          ref={categoryRailRef}
          role="region"
          aria-label="Shop by category"
          className="flex snap-x snap-mandatory gap-0 overflow-x-auto overscroll-x-contain pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:grid md:grid-cols-2 md:gap-[3px] md:overflow-visible md:pb-0"
        >
          {categoryTiles.map((tile) => (
            <Link
              key={tile.label}
              to={tile.query ? `/shop?category=${tile.query}` : "/shop"}
              className="group relative flex aspect-[3/4] w-[92vw] max-w-[420px] shrink-0 snap-start flex-col justify-between overflow-hidden px-7 py-5 transition-shadow duration-300 sm:px-9 sm:py-7 md:w-auto md:max-w-none"
            >
              <CategoryImageCarousel
                images={tile.images}
                imagePosition={tile.query === "Men" ? "md:object-[70%_center]" : "object-center"}
              />

              {/* Gradient Vignette Overlay */}
              <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/40 to-black/20 transition-opacity duration-300 group-hover:from-black/95 group-hover:via-black/50" />

              {/* Bottom Details */}
              <div className="relative z-10 mt-auto space-y-1.5 text-white">
                <h3 className="text-2xl font-black uppercase tracking-tight drop-shadow-sm sm:text-3xl lg:text-4xl">
                  {tile.label}
                </h3>
                <p className="line-clamp-2 break-words text-[11px] font-medium leading-4 text-white/80 sm:text-xs sm:leading-5">
                  {tile.subtitle}
                </p>
                <div className="pt-2">
                  <span className="inline-flex items-center gap-1 border border-white/80 px-3 py-1.5 text-[11px] font-bold uppercase tracking-widest text-white transition-colors group-hover:bg-white group-hover:text-[var(--ink)]">
                    Explore <span aria-hidden="true">→</span>
                  </span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      </section>

      {featuredCollections.length > 0 && (
        <section className="py-8 sm:py-12">
          <div className="home-product-content">
            <div className="mb-5 flex items-end justify-between gap-4 sm:mb-6">
              <div>
                <p className="eyebrow mb-2">Limited edits</p>
                <h2 className="text-2xl font-bold tracking-tight text-[var(--ink)] sm:text-3xl">Featured collections</h2>
              </div>
              <Link to="/collections" className="shrink-0 text-xs font-bold uppercase tracking-[0.12em] text-[var(--ink)] transition-colors hover:text-[var(--accent)]">
                View all
              </Link>
            </div>
            <div className={`grid gap-4 sm:gap-5 ${featuredCollections.length === 1 ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3"}`}>
              {featuredCollections.map((collection) => {
                const isSingleFeatured = featuredCollections.length === 1;
                const image = collection.cardImage || collection.bannerImage;
                const collectionType = collection.type === "COLLABORATION"
                  ? "Collaboration"
                  : collection.type === "HANDMADE" ? "Handmade" : "Curated edit";
                return (
                  <Link
                    key={collection.id}
                    to={`/collections/${collection.slug}`}
                    className={`group relative isolate flex overflow-hidden rounded-2xl bg-stone-800 text-white shadow-sm ring-1 ring-black/5 transition duration-300 hover:-translate-y-1 hover:shadow-xl ${isSingleFeatured ? "min-h-[19rem] aspect-[4/3] sm:min-h-[22rem] sm:aspect-[16/7]" : "min-h-[19rem] aspect-[4/3]"}`}
                  >
                    {image && (
                      <img
                        src={getCloudinaryDeliveryUrl(image, { width: 1200 })}
                        srcSet={getCloudinaryImageSrcSet(image, [480, 768, 1200]) || undefined}
                        sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 33vw"
                        alt=""
                        loading="lazy"
                        className="absolute inset-0 h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.04]"
                      />
                    )}
                    <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/25 to-black/5 transition-colors duration-300 group-hover:from-black/90" />
                    <div className="absolute inset-0 bg-gradient-to-r from-black/25 via-transparent to-transparent opacity-70" />
                    <div className={`relative z-10 mt-auto w-full p-5 sm:p-7 ${isSingleFeatured ? "sm:p-9 lg:p-11" : ""}`}>
                      <span className="inline-flex rounded-full border border-white/35 bg-black/15 px-3 py-1 text-[9px] font-bold uppercase tracking-[0.16em] text-white/90 backdrop-blur-sm">
                        {collectionType}
                      </span>
                      <h3 className={`mt-3 max-w-3xl font-bold tracking-tight text-white ${isSingleFeatured ? "text-3xl sm:text-4xl lg:text-5xl" : "text-2xl sm:text-3xl"}`}>
                        {collection.name}
                      </h3>
                      {collection.description && (
                        <p className={`mt-2 line-clamp-2 max-w-2xl text-sm leading-6 text-white/80 ${isSingleFeatured ? "sm:text-base" : ""}`}>
                          {collection.description}
                        </p>
                      )}
                      <span className="mt-5 inline-flex items-center gap-2 rounded-full bg-white px-4 py-2.5 text-[10px] font-bold uppercase tracking-[0.12em] text-[var(--ink)] transition-colors group-hover:bg-[var(--accent)] group-hover:text-white">
                        Explore collection <ArrowRight size={14} aria-hidden="true" />
                      </span>
                    </div>
                  </Link>
                );
              })}
            </div>
          </div>
        </section>
      )}

      <ProductRail
        eyebrow="Just landed"
        title="New in"
        description="Fresh shapes, easy layers, and the pieces that set the tone for your next fit."
        products={arrivals.length ? arrivals : fallbackArrivals}
        actionLabel="Shop new arrivals"
        promo={promoBanners["new-in-store"]}
      />
      <ProductRail
        eyebrow="The repeat rotation"
        title="Best sellers"
        description="The fits our community keeps reaching for, now in the everyday edit."
        products={bestsellers.length ? bestsellers : products}
        actionLabel="Shop best sellers"
        promo={promoBanners["featured-product"]}
      />
      <CategoryShowcase />
      <FestiveOfferSection />
      <OurPolicy />
    </div>
  );
};

export default Home;
