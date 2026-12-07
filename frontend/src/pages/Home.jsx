/* eslint-disable no-unused-vars */
/* eslint-disable react/prop-types */
import React, { useContext, useEffect, useMemo, useRef, useState } from "react";
import Hero from "../components/Hero";
import FestiveOfferSection from "../components/FestiveOfferSection";
import CategoryShowcase from "../components/CategoryShowcase";
import OurPolicy from "../components/OurPolicy";
import ProductRail from "../components/ProductRail";
import { Link } from "react-router-dom";
import { ShopContext } from "../context/ShopContext";
import { getStorefrontName } from "../constants/storefrontContent";
import { assets } from "../assets/assets";
import axios from "axios";
import SeoHead from "../components/SeoHead";
import { getAbsoluteSiteUrl } from "../utils/seo";

const CATEGORY_IMAGE_INTERVAL = 4000;
const CATEGORY_IMAGE_TRANSITION = 700;

const getProductCover = (product) => {
  const image = product?.image;
  if (Array.isArray(image)) {
    return image.find((url) => typeof url === "string" && url.trim()) || "";
  }
  return typeof image === "string" ? image : "";
};

const shuffleImages = (images) => {
  const shuffled = [...images];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const target = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[target]] = [shuffled[target], shuffled[index]];
  }
  return shuffled;
};

const getRecentCategoryImages = (products, categoryName) => shuffleImages(
  products
    .filter((product) =>
      String(product.category || "")
        .split(",")
        .some((category) => category.trim().toLowerCase() === categoryName.toLowerCase())
    )
    .sort((first, second) => Number(second.date || 0) - Number(first.date || 0))
    .map(getProductCover)
    .filter(Boolean)
    .slice(0, 5)
);

const CategoryImageCarousel = ({ images }) => {
  const [activeIndex, setActiveIndex] = useState(0);
  const [previousIndex, setPreviousIndex] = useState(null);
  const [isTransitioning, setIsTransitioning] = useState(false);
  const activeIndexRef = useRef(0);

  useEffect(() => {
    activeIndexRef.current = 0;
    setActiveIndex(0);
    setPreviousIndex(null);
    setIsTransitioning(false);

    if (images.length < 2) return undefined;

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
  }, [images]);

  const imageClassName =
    "absolute inset-0 h-full w-full object-cover object-center transition-[opacity,transform] duration-700 ease-in-out group-hover:scale-110";

  return (
    <div className="absolute inset-0">
      <img
        src={images[activeIndex]}
        alt=""
        aria-hidden="true"
        className={`${imageClassName} ${
          previousIndex !== null && !isTransitioning ? "opacity-0" : "opacity-100"
        }`}
      />
      {previousIndex !== null && (
        <img
          src={images[previousIndex]}
          alt=""
          aria-hidden="true"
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
  const storeName = getStorefrontName(storefrontContent);
  const [subcategories, setSubcategories] = useState([]);
  const [featuredCollections, setFeaturedCollections] = useState([]);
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
    const womenSub = subcategories.find(
      (subcategory) => subcategory.category?.name?.toLowerCase() === "women" && subcategory.image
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
        images: womenImages.length
          ? womenImages
          : [womenSub?.image || assets.p_img2 || assets.p_img1],
      },
      {
        label: "Everyday Essentials",
        subtitle: "All-Season Signatures & Timeless Basics",
        query: "",
        images: [assets.p_img8 || assets.p_img14 || assets.hero_img],
      },
    ];
  }, [products, subcategories]);

  return (
    <div className="overflow-hidden">
      <SeoHead
        title={`${storeName} | Contemporary Clothing in Nepal`}
        description={homeDescription}
        path="/"
        image={featuredImage}
        structuredData={homeStructuredData}
      />
      <Hero />

      <section className="storefront-section py-8 text-center sm:py-10">
        <h1 className="font-display text-2xl font-bold tracking-tight text-[var(--ink)] sm:text-3xl">
          Contemporary clothing for Nepal
        </h1>
        <p className="mx-auto mt-3 max-w-2xl text-sm leading-relaxed text-[var(--muted)]">
          Explore thoughtfully selected everyday essentials and streetwear-inspired styles for men and women at {storeName}.
        </p>
      </section>

      {/* --- ATTRACTIVE CATEGORY SHOWCASE TILES (STREETWEAR EDITORIAL) --- */}
      <section className="storefront-section py-6 sm:py-8 lg:py-12">
        <div className="grid grid-cols-1 gap-4 sm:gap-5 md:grid-cols-3">
          {categoryTiles.map((tile) => (
            <Link
              key={tile.label}
              to={tile.query ? `/shop?category=${tile.query}` : "/shop"}
              className="group relative flex h-[260px] flex-col justify-between overflow-hidden rounded-2xl p-5 shadow-md transition-all duration-300 hover:shadow-2xl sm:h-[340px] sm:p-6 md:h-[360px] lg:h-[400px]"
            >
              <CategoryImageCarousel images={tile.images} />

              {/* Gradient Vignette Overlay */}
              <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/40 to-black/20 transition-opacity duration-300 group-hover:from-black/95 group-hover:via-black/50" />

              {/* Bottom Details */}
              <div className="relative z-10 mt-auto space-y-1.5 text-white">
                <h3 className="text-2xl sm:text-3xl font-black uppercase tracking-tight drop-shadow-sm">
                  {tile.label}
                </h3>
                <p className="text-xs font-medium text-white/80 line-clamp-1">
                  {tile.subtitle}
                </p>
                <div className="pt-2">
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold uppercase tracking-widest text-[var(--accent)] transition-colors underline group-hover:text-white">
                    Explore Drops →
                  </span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      </section>

      {featuredCollections.length > 0 && (
        <section className="storefront-section py-8 sm:py-12">
          <div className="mb-5 flex items-end justify-between gap-4">
            <div>
              <p className="eyebrow mb-2">Limited edits</p>
              <h2 className="text-2xl font-bold tracking-tight text-[var(--ink)] sm:text-3xl">Featured collections</h2>
            </div>
            <Link to="/collections" className="text-xs font-bold uppercase tracking-[0.12em] text-[var(--ink)] hover:text-[var(--accent)]">
              View all
            </Link>
          </div>
          <div className="grid gap-4 md:grid-cols-3">
            {featuredCollections.map((collection) => (
              <Link
                key={collection.id}
                to={`/collections/${collection.slug}`}
                className="group relative flex min-h-64 overflow-hidden rounded-2xl bg-stone-300"
              >
                {(collection.cardImage || collection.bannerImage) && (
                  <img
                    src={collection.cardImage || collection.bannerImage}
                    alt=""
                    loading="lazy"
                    className="absolute inset-0 h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                  />
                )}
                <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/10 to-transparent" />
                <div className="relative z-10 mt-auto p-5 text-white">
                  <p className="text-[9px] font-bold uppercase tracking-[0.16em] text-white/75">
                    {collection.type === "COLLABORATION" ? "Collaboration" : collection.type === "HANDMADE" ? "Handmade" : "Curated edit"}
                  </p>
                  <h3 className="mt-1 text-xl font-bold">{collection.name}</h3>
                  <span className="mt-2 inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-[0.12em]">
                    Explore <span aria-hidden="true">→</span>
                  </span>
                </div>
              </Link>
            ))}
          </div>
        </section>
      )}

      <ProductRail
        eyebrow="Just landed"
        title="New in"
        description="Fresh shapes, easy layers, and the pieces that set the tone for your next fit."
        products={arrivals.length ? arrivals : fallbackArrivals}
        actionLabel="Shop new arrivals"
      />
      <FestiveOfferSection />
      <ProductRail
        eyebrow="The repeat rotation"
        title="Best sellers"
        description="The fits our community keeps reaching for, now in the everyday edit."
        products={bestsellers.length ? bestsellers : products}
        actionLabel="Shop best sellers"
      />
      <CategoryShowcase />
      <OurPolicy />
    </div>
  );
};

export default Home;
