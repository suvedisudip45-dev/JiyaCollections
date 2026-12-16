/* eslint-disable react/prop-types */
import { ArrowRight, ChevronLeft, ChevronRight } from "lucide-react";
import { useRef } from "react";
import { Link } from "react-router-dom";
import ProductItem from "./ProductItem";
import useCarouselVisibility from "../hooks/useCarouselVisibility";
import {
  getCloudinaryDeliveryUrl,
  getCloudinaryImageSrcSet,
} from "../utils/cloudinaryDelivery";

const ProductRail = ({ eyebrow, title, description, products = [], actionLabel = "Shop all", promo }) => {
  const railRef = useRef(null);
  const {
    ref: promoRef,
    hasBeenVisible: hasPromoBeenVisible,
  } = useCarouselVisibility();
  const moveRail = (direction) => {
    railRef.current?.scrollBy({ left: direction * 320, behavior: "smooth" });
  };

  if (!products.length) return null;

  return (
    <section className="py-4 sm:py-5 lg:py-6">
      {promo && (
        <Link
          ref={promoRef}
          to={promo.href}
          className="home-promo-banner group relative mb-4 block aspect-[3/4] overflow-hidden bg-stone-300 text-white sm:mb-5 md:aspect-[1920/820]"
        >
          {hasPromoBeenVisible && (
            <picture className="absolute inset-0">
              {promo.mobileImage && promo.mobileImage !== promo.image && (
                <source
                  media="(max-width: 767px)"
                  srcSet={getCloudinaryDeliveryUrl(promo.mobileImage, { width: 1080 })}
                  sizes="100vw"
                />
              )}
              <img
                src={getCloudinaryDeliveryUrl(promo.image, { width: 1920 })}
                srcSet={getCloudinaryImageSrcSet(promo.image, [640, 960, 1280, 1920]) || undefined}
                sizes="100vw"
                alt=""
                aria-hidden="true"
                loading="eager"
                className="h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.02]"
              />
            </picture>
          )}
          <div className="absolute inset-0 bg-black/20 transition-colors duration-300 group-hover:bg-black/30" />
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-5 px-5 text-center sm:gap-8">
            <h2 className="text-balance text-2xl font-bold uppercase leading-tight tracking-[-0.02em] text-white drop-shadow-lg sm:text-4xl lg:text-5xl">
              {promo.bannerTitle}
            </h2>
            <span className="shop-now-promo inline-flex min-h-9 items-center rounded-full bg-[var(--accent)] px-5 py-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-white shadow-lg transition-colors group-hover:bg-[var(--accent-hover)] sm:text-xs">
              {promo.bannerActionLabel || "Shop now"}
            </span>
          </div>
        </Link>
      )}
      <div className="home-product-content">
        <div className="mb-4 flex items-end justify-between gap-4 sm:mb-5 sm:gap-6">
          <div>
            <p className="eyebrow mb-3">{eyebrow}</p>
            <h2 className="text-2xl font-bold tracking-[-0.04em] sm:text-4xl lg:text-5xl">{title}</h2>
            {description && <p className="mt-3 max-w-lg text-sm text-[var(--muted)]">{description}</p>}
          </div>
          <div className="hidden items-center gap-3 sm:flex">
            <button onClick={() => moveRail(-1)} className="icon-button inline-flex h-10 w-10 border border-[var(--line)]" aria-label={`Previous ${title.toLowerCase()} products`}><ChevronLeft size={18} /></button>
            <button onClick={() => moveRail(1)} className="icon-button inline-flex h-10 w-10 border border-[var(--line)]" aria-label={`Next ${title.toLowerCase()} products`}><ChevronRight size={18} /></button>
            <Link to={promo?.href || "/shop"} className="ml-3 hidden items-center gap-2 text-xs font-bold uppercase tracking-[0.14em] lg:flex">{actionLabel} <ArrowRight size={15} /></Link>
          </div>
        </div>
        <div ref={railRef} className="flex snap-x gap-3 overflow-x-auto pb-2 sm:gap-5">
          {products.slice(0, 10).map((item) => (
            <div key={item._id} className="home-product-card snap-start">
              <ProductItem {...item} id={item._id} image={item.image} stockQuantity={item.stockQuantity ?? 0} />
            </div>
          ))}
        </div>
        <Link to={promo?.href || "/shop"} className="mt-5 inline-flex items-center gap-2 text-xs font-bold uppercase tracking-[0.14em] sm:hidden">{actionLabel} <ArrowRight size={15} /></Link>
      </div>
    </section>
  );
};

export default ProductRail;