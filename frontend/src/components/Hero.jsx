import { useContext, useEffect, useMemo, useState } from "react";
import { ArrowRight, Sparkles } from "lucide-react";
import { Link } from "react-router-dom";
import { ShopContext } from "../context/ShopContext";
import { assets } from "../assets/assets";
import "./Hero.css";

const HERO_SLIDE_DURATION = 4000;
const MAX_HERO_SLIDES = 5;

const getProductImage = (product) => {
  if (Array.isArray(product?.image)) {
    return product.image.find((image) => typeof image === "string" && image.trim()) || "";
  }
  return typeof product?.image === "string" ? product.image : "";
};

const Hero = () => {
  const { products, currency } = useContext(ShopContext);
  const [activeIndex, setActiveIndex] = useState(0);

  const slides = useMemo(() => {
    const productsWithImages = (products || []).filter((product) => getProductImage(product));
    const arrivals = productsWithImages.filter((product) => product.newInStore);
    const otherProducts = productsWithImages.filter((product) => !product.newInStore);
    const selectedProducts = [...arrivals, ...otherProducts].slice(0, MAX_HERO_SLIDES);

    if (selectedProducts.length === 0) {
      return [
        {
          id: "featured-collection",
          image: assets.hero_img,
          name: "Find your next favorite",
          isNewArrival: true,
          productId: null,
          price: 0,
          discount: 0,
        },
        {
          id: "everyday-edit",
          image: assets.about_img,
          name: "Everyday styles, made yours",
          isNewArrival: false,
          productId: null,
          price: 0,
          discount: 0,
        },
      ];
    }

    const productSlides = selectedProducts.map((product) => ({
      id: product._id || product.id || product.name,
      image: getProductImage(product),
      name: product.name || "Featured style",
      isNewArrival: Boolean(product.newInStore),
      productId: product._id || product.id,
      price: Number(product.price) || 0,
      discount: Number(product.discount) || 0,
    }));

    return productSlides.length > 1
      ? productSlides
      : [
          ...productSlides,
          {
            id: "everyday-edit",
            image: assets.about_img,
            name: "Everyday styles, made yours",
            isNewArrival: false,
            productId: null,
            price: 0,
            discount: 0,
          },
        ];
  }, [products]);

  const activeSlide = slides[activeIndex] || slides[0];
  const finalPrice = activeSlide.discount > 0
    ? Math.round(activeSlide.price * (1 - activeSlide.discount / 100))
    : activeSlide.price;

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
        <img
          key={`${activeSlide.id}-${activeIndex}`}
          src={activeSlide.image}
          alt=""
          aria-hidden="true"
          className="hero-carousel-image absolute inset-0 h-full w-full object-cover object-top"
        />
        <div className="absolute inset-0 bg-black/45" />
        <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/30 to-black/25" />

        <div className="relative z-10 flex min-h-[520px] items-center justify-center px-5 pb-20 pt-14 text-center sm:min-h-[580px] sm:px-10 lg:min-h-[620px]">
          <div key={`copy-${activeSlide.id}-${activeIndex}`} className="hero-carousel-copy mx-auto max-w-4xl">
            <p className="flex items-center justify-center gap-3 text-[10px] font-extrabold uppercase tracking-[0.2em] text-amber-300 sm:text-xs">
              <span className="h-px w-8 bg-amber-300" />
              <Sparkles size={13} aria-hidden="true" />
              {activeSlide.isNewArrival ? "Featured arrival · New season" : "Featured style · Aashrit Corner"}
              <span className="h-px w-8 bg-amber-300" />
            </p>

            <h1 className="mt-5 text-balance text-4xl font-black uppercase leading-[0.98] tracking-tight text-white drop-shadow-lg sm:text-6xl lg:text-7xl">
              {activeSlide.name}
            </h1>
            <p className="mx-auto mt-4 max-w-xl text-sm font-medium text-white/85 drop-shadow sm:text-base">
              Fresh styles for everyday movement. Find your next favorite at Aashrit Corner.
            </p>

            {activeSlide.productId && (
              <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
                <span className="rounded-lg border border-white/25 bg-black/35 px-4 py-2 text-lg font-black text-white backdrop-blur-sm sm:text-xl">
                  {currency}{finalPrice.toLocaleString()}
                  {activeSlide.discount > 0 && (
                    <span className="ml-2 text-xs font-bold text-white/55 line-through">
                      {currency}{activeSlide.price.toLocaleString()}
                    </span>
                  )}
                </span>
                {activeSlide.discount > 0 && (
                  <span className="rounded-md bg-rose-600 px-2.5 py-1 text-[10px] font-black uppercase tracking-wide text-white">
                    {activeSlide.discount}% off
                  </span>
                )}
              </div>
            )}

            <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
              {activeSlide.productId && (
                <Link
                  to={`/product/${encodeURIComponent(activeSlide.productId)}`}
                  className="inline-flex min-h-11 items-center gap-2 rounded-md bg-white px-6 py-3 text-[10px] font-black uppercase tracking-[0.14em] text-black transition-colors hover:bg-amber-300 sm:text-xs"
                >
                  Shop now <ArrowRight size={15} aria-hidden="true" />
                </Link>
              )}
              <Link
                to="/shop"
                className="inline-flex min-h-11 items-center rounded-md border border-white/55 bg-black/20 px-6 py-3 text-[10px] font-bold uppercase tracking-[0.14em] text-white backdrop-blur-sm transition-colors hover:bg-white/15 sm:text-xs"
              >
                Explore shop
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
