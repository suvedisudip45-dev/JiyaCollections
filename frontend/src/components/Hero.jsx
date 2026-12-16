import { useContext, useEffect, useMemo, useState } from "react";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { ShopContext } from "../context/ShopContext";
import { assets, products as bundledProducts } from "../assets/assets";
import { DEFAULT_STOREFRONT_CONTENT } from "../constants/storefrontContent";
import useCarouselVisibility from "../hooks/useCarouselVisibility";
import {
  getCloudinaryDeliveryUrl,
  getCloudinaryImageSrcSet,
} from "../utils/cloudinaryDelivery";
import "./Hero.css";

const HERO_SLIDE_DURATION = 7000;

const getProductImage = (product) => {
  if (Array.isArray(product?.image)) {
    return product.image.find((image) => typeof image === "string" && image.trim()) || "";
  }
  return typeof product?.image === "string" ? product.image : "";
};

const shuffle = (items) => {
  const shuffled = [...items];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const target = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[target]] = [shuffled[target], shuffled[index]];
  }
  return shuffled;
};

const Hero = () => {
  const { products, storefrontContent, theme } = useContext(ShopContext);
  const {
    ref: carouselRef,
    isVisible: isCarouselVisible,
    hasBeenVisible,
  } = useCarouselVisibility();
  const [activeIndex, setActiveIndex] = useState(0);

  const slides = useMemo(() => {
    const configuredSlides = Array.isArray(storefrontContent?.heroCarousel)
      && storefrontContent.heroCarousel.length >= DEFAULT_STOREFRONT_CONTENT.heroCarousel.length
      && storefrontContent.heroCarousel.length <= DEFAULT_STOREFRONT_CONTENT.heroCarousel.length + 4
      ? storefrontContent.heroCarousel
      : DEFAULT_STOREFRONT_CONTENT.heroCarousel;
    const catalog = (products?.length ? products : bundledProducts)
      .filter((product) => getProductImage(product));
    const randomizedCatalog = shuffle(catalog);
    const menProduct = catalog.find((product) => String(product.category || "").toLowerCase().startsWith("men"));
    const womenProduct = catalog.find((product) => String(product.category || "").toLowerCase().startsWith("women"));
    const newArrivalProduct = catalog.find((product) => product.newInStore) || catalog[0];
    const featuredProduct = catalog.find((product) => product.bestseller) || catalog[0];

    return configuredSlides.map((slide, index) => {
      const exploreFallback = randomizedCatalog.length
        ? randomizedCatalog[(index - 4) % randomizedCatalog.length]
        : undefined;
      const fallbackProduct = {
        "shop-men": menProduct,
        "shop-women": womenProduct,
        "new-in-store": newArrivalProduct,
        "featured-product": featuredProduct,
      }[slide.id] || exploreFallback;
      const productId = featuredProduct?._id || featuredProduct?.id;
      const href = slide.id === "shop-men"
        ? "/shop?category=Men"
        : slide.id === "shop-women"
          ? "/shop?category=Women"
          : slide.id === "new-in-store"
            ? "/shop?featured=new"
            : slide.id === "featured-product" && productId
              ? `/product/${encodeURIComponent(productId)}`
              : "/shop";
      const actionLabel = slide.id === "shop-men"
        ? "Shop Men"
        : slide.id === "shop-women"
          ? "Shop Women"
          : slide.id === "new-in-store"
            ? "Explore New Arrivals"
            : slide.id === "featured-product"
              ? "Discover the Product"
              : "Explore the Shop";

      return {
        ...slide,
        image: slide.image || getProductImage(fallbackProduct) || assets.hero_img,
        href,
        actionLabel,
      };
    });
  }, [products, storefrontContent?.heroCarousel]);

  const activeSlide = slides[activeIndex] || slides[0];

  useEffect(() => {
    setActiveIndex(0);
  }, [slides.length]);

  useEffect(() => {
    if (
      slides.length < 2 ||
      !isCarouselVisible ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      return undefined;
    }

    const timeout = window.setTimeout(() => {
      setActiveIndex((currentIndex) => (currentIndex + 1) % slides.length);
    }, HERO_SLIDE_DURATION);

    return () => window.clearTimeout(timeout);
  }, [activeIndex, isCarouselVisible, slides.length]);

  const showSlide = (index) => setActiveIndex(index);
  const desktopImageSrcSet = getCloudinaryImageSrcSet(activeSlide.image, [
    640,
    960,
    1280,
    1920,
  ]);
  const mobileImageSrcSet = activeSlide.mobileImage
    ? getCloudinaryImageSrcSet(activeSlide.mobileImage, [480, 720, 1080])
    : "";

  return (
    <section
      ref={carouselRef}
      aria-label="Featured styles"
      aria-roledescription="carousel"
      className="relative w-full max-w-none overflow-hidden bg-[#d6c9b6] text-white"
    >
      <div className="relative aspect-[3/4] md:aspect-[1920/820]">
        {hasBeenVisible && (
          <picture key={`${activeSlide.id}-${activeIndex}`} className="absolute inset-0">
            {activeSlide.mobileImage && activeSlide.mobileImage !== activeSlide.image && (
              <source
                media="(max-width: 767px)"
                srcSet={mobileImageSrcSet || getCloudinaryDeliveryUrl(activeSlide.mobileImage, { width: 1080 })}
                sizes="100vw"
              />
            )}
            <img
              src={getCloudinaryDeliveryUrl(activeSlide.image, { width: 1920 })}
              srcSet={desktopImageSrcSet || undefined}
              sizes="100vw"
              alt=""
              aria-hidden="true"
              loading="eager"
              className="hero-carousel-image h-full w-full object-cover object-top"
            />
          </picture>
        )}

        <div className="absolute inset-0 z-10 flex items-end justify-center px-5 pb-12 pt-14 text-center sm:px-10 sm:pb-14 lg:pb-14">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/85 via-black/45 to-black/10"
          />
          <div key={`copy-${activeSlide.id}-${activeIndex}`} className="hero-carousel-copy mx-auto max-w-4xl bg-transparent px-4 py-3 sm:px-0 sm:py-0">
            <h1 className="text-balance font-display text-[1.7rem] font-bold uppercase leading-[1.05] tracking-[0.015em] text-white [text-shadow:0_1px_2px_rgba(0,0,0,1),0_3px_12px_rgba(0,0,0,0.95)] sm:text-[2.05rem] lg:text-[2.7rem] xl:text-[3.4rem]">
              {activeSlide.title}
            </h1>
            <p className="mx-auto mt-2 max-w-xl text-[11px] font-semibold leading-5 text-white [text-shadow:0_1px_2px_rgba(0,0,0,1),0_2px_8px_rgba(0,0,0,0.95)] sm:text-[13px] sm:leading-6 lg:text-[15px]">
              {activeSlide.description}
            </p>

            <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
              <Link
                to={activeSlide.href}
                className={`hero-carousel-action group inline-flex min-h-11 items-center gap-2 rounded-full border px-6 py-3 text-[11px] font-semibold uppercase tracking-[0.08em] shadow-lg shadow-black/20 transition-all duration-300 hover:-translate-y-0.5 hover:shadow-xl sm:text-[13px] ${
                  theme === "dark"
                    ? "border-[#f5f2eb] bg-[#f5f2eb] text-[#171814] hover:border-white hover:bg-white"
                    : "border-white/90 bg-white text-[#211f1a] hover:border-[#f0ece4] hover:bg-[#f0ece4]"
                }`}
              >
                {activeSlide.actionLabel}
                <ArrowRight size={15} aria-hidden="true" className="transition-transform duration-300 group-hover:translate-x-1" />
              </Link>
            </div>
          </div>
          {slides.length > 1 && (
            <div
              role="group"
              className="absolute bottom-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 sm:bottom-4"
              aria-label="Choose featured slide"
            >
              {slides.map((slide, index) => (
                <button
                  key={slide.id}
                  type="button"
                  onClick={() => showSlide(index)}
                  aria-label={`Show slide ${index + 1}: ${slide.title || slide.id}`}
                  aria-current={index === activeIndex ? "true" : undefined}
                  className="relative flex h-6 w-6 items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white"
                >
                  {index === activeIndex && (
                    <svg
                      className="absolute inset-0 -rotate-90"
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                    >
                      <circle
                        cx="12"
                        cy="12"
                        r="9.5"
                        fill="none"
                        stroke="rgba(255,255,255,0.35)"
                        strokeWidth="1.5"
                      />
                      <circle
                        cx="12"
                        cy="12"
                        r="9.5"
                        fill="none"
                        stroke="white"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        className="hero-carousel-progress"
                        style={{ "--hero-carousel-duration": `${HERO_SLIDE_DURATION}ms` }}
                      />
                    </svg>
                  )}
                  <span
                    className={`relative h-2.5 w-2.5 rounded-full ${
                      index === activeIndex ? "bg-white" : "bg-white/55"
                    }`}
                  />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
};

export default Hero;
