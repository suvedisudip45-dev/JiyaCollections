import { useContext, useEffect, useMemo, useState } from "react";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { ShopContext } from "../context/ShopContext";
import { assets, products as bundledProducts } from "../assets/assets";
import { DEFAULT_STOREFRONT_CONTENT } from "../constants/storefrontContent";
import "./Hero.css";

const HERO_SLIDE_DURATION = 4000;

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
  const { products, storefrontContent } = useContext(ShopContext);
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
    if (slides.length < 2 || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      return undefined;
    }

    const timeout = window.setTimeout(() => {
      setActiveIndex((currentIndex) => (currentIndex + 1) % slides.length);
    }, HERO_SLIDE_DURATION);

    return () => window.clearTimeout(timeout);
  }, [activeIndex, slides.length]);

  const showSlide = (index) => setActiveIndex(index);

  return (
    <section
      aria-label="Featured styles"
      aria-roledescription="carousel"
      className="relative mx-auto w-full max-w-[1440px] overflow-hidden bg-[#111210] text-white"
    >
      <div className="relative min-h-[520px] sm:min-h-[580px] lg:min-h-[620px]">
        <picture key={`${activeSlide.id}-${activeIndex}`} className="absolute inset-0">
          {activeSlide.mobileImage && activeSlide.mobileImage !== activeSlide.image && (
            <source media="(max-width: 767px)" srcSet={activeSlide.mobileImage} />
          )}
          <img
            src={activeSlide.image}
            alt=""
            aria-hidden="true"
            className="hero-carousel-image h-full w-full object-cover object-top"
          />
        </picture>
        <div className="absolute inset-0 bg-black/45" />
        <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/30 to-black/25" />

        <div className="relative z-10 flex min-h-[520px] items-center justify-center px-5 pb-20 pt-14 text-center sm:min-h-[580px] sm:px-10 lg:min-h-[620px]">
          <div key={`copy-${activeSlide.id}-${activeIndex}`} className="hero-carousel-copy mx-auto max-w-4xl">
            <p className="flex items-center justify-center gap-3 text-[10px] font-extrabold uppercase tracking-[0.2em] text-amber-300 sm:text-xs">
              <span className="h-px w-8 bg-amber-300" />
              Aashrit Corner
              <span className="h-px w-8 bg-amber-300" />
            </p>

            <h1 className="mt-5 text-balance font-serif text-4xl font-medium leading-[1.05] tracking-[0.01em] text-white drop-shadow-lg sm:text-6xl lg:text-7xl">
              {activeSlide.title}
            </h1>
            <p className="mx-auto mt-4 max-w-xl text-sm font-medium text-white/85 drop-shadow sm:text-base">
              {activeSlide.description}
            </p>

            <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
              <Link
                to={activeSlide.href}
                className="inline-flex min-h-11 items-center gap-2 rounded-md bg-white px-6 py-3 text-xs font-semibold tracking-[0.06em] text-black transition-colors hover:bg-amber-300 sm:text-sm"
              >
                {activeSlide.actionLabel} <ArrowRight size={15} aria-hidden="true" />
              </Link>
            </div>
          </div>
        </div>

        {slides.length > 1 && (
          <div className="absolute bottom-5 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2.5" aria-label="Choose featured slide">
            {slides.map((slide, index) => (
              <button
                key={slide.id}
                type="button"
                onClick={() => showSlide(index)}
                aria-label={`Show slide ${index + 1}: ${slide.name}`}
                aria-current={index === activeIndex ? "true" : undefined}
                className="relative flex h-5 w-5 items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline-white"
              >
                <svg className="absolute inset-0 -rotate-90" viewBox="0 0 24 24" aria-hidden="true">
                  {index === activeIndex && (
                    <circle
                      cx="12"
                      cy="12"
                      r="9.5"
                      fill="none"
                      stroke="rgba(255,255,255,0.55)"
                      strokeWidth="1.5"
                    />
                  )}
                  {index === activeIndex && (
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
                  )}
                </svg>
                <span className={`relative rounded-full ${index === activeIndex ? "h-1 w-1 bg-white" : "h-2.5 w-2.5 bg-white/55"}`} />
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};

export default Hero;
