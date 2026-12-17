/* eslint-disable react/prop-types */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeftRight, X } from "lucide-react";
import { getCloudinaryDeliveryUrl } from "../utils/cloudinaryDelivery";

const getProductId = (product) => String(product?._id || product?.id || "");

const getList = (value) => {
  if (Array.isArray(value)) {
    return value
      .map((item) => typeof item === "string" ? item.trim() : String(item?.name || "").trim())
      .filter(Boolean);
  }
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return getList(parsed);
  } catch {
    return [value.trim()];
  }
  return [value.trim()];
};

const getFirstImage = (value) => {
  const images = getList(value);
  return images[0] || "";
};

const getDisplayPrice = (product) => {
  const price = Number(product?.price || 0);
  const discount = Number(product?.discount || 0);
  return discount > 0 ? Math.round(price * (1 - discount / 100)) : price;
};

const ProductComparison = ({ selectedProducts = [], currency, onRemoveProduct, onClear }) => {
  const [isOpen, setIsOpen] = useState(false);
  const canCompare = selectedProducts.length === 2;

  useEffect(() => {
    if (!isOpen) return undefined;
    const previousOverflow = document.body.style.overflow;
    const closeOnEscape = (event) => {
      if (event.key === "Escape") setIsOpen(false);
    };
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [isOpen]);

  if (selectedProducts.length === 0) return null;

  const features = [
    { label: "Quality tier", value: (product) => product.tier ? `Tier ${product.tier}` : "Not assigned" },
    { label: "Price", value: (product) => `${currency}${getDisplayPrice(product).toLocaleString()}` },
    { label: "Sizes", value: (product) => getList(product.sizes) },
    { label: "Colors", value: (product) => getList(product.colors) },
    { label: "Pros", value: (product) => getList(product.pros) },
    { label: "Cons", value: (product) => getList(product.cons) },
  ];

  return (
    <>
      <div
        role="region"
        aria-label="Product comparison selection"
        className="fixed inset-x-3 bottom-3 z-[70] mx-auto max-w-3xl pb-[env(safe-area-inset-bottom)]"
      >
        <div className="flex flex-col gap-3 rounded-2xl border border-stone-200 bg-[var(--white)] p-3 shadow-[0_12px_40px_rgba(0,0,0,0.2)] backdrop-blur-md sm:flex-row sm:items-center sm:px-4">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-bold text-[var(--ink)]">
              Compare products <span className="font-medium text-[var(--muted)]">{selectedProducts.length}/2 selected</span>
            </p>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {selectedProducts.map((product) => {
                const productId = getProductId(product);
                return (
                  <span
                    key={productId}
                    className="inline-flex max-w-full items-center gap-1 rounded-full bg-stone-100 py-1 pl-2.5 pr-1 text-[10px] font-medium text-[var(--ink)]"
                  >
                    <span className="max-w-[9rem] truncate">{product.name}</span>
                    <button
                      type="button"
                      onClick={() => onRemoveProduct(productId)}
                      aria-label={`Remove ${product.name} from comparison`}
                      className="grid h-6 w-6 shrink-0 place-items-center rounded-full hover:bg-stone-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                    >
                      <X size={12} />
                    </button>
                  </span>
                );
              })}
            </div>
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClear}
              className="min-h-10 rounded-lg px-3 text-xs font-semibold text-[var(--muted)] hover:bg-stone-100 hover:text-[var(--ink)]"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => setIsOpen(true)}
              disabled={!canCompare}
              className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-[var(--ink)] px-4 text-xs font-bold text-[var(--paper)] transition-colors hover:bg-[var(--accent)] hover:text-[var(--paper)] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <ArrowLeftRight size={15} />
              Compare
            </button>
          </div>
        </div>
      </div>

      {isOpen && canCompare && (
        <div
          className="fixed inset-0 z-[100] flex items-end justify-center bg-black/60 p-2 sm:items-center sm:p-6"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setIsOpen(false);
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="product-comparison-title"
            className="max-h-[92dvh] w-full max-w-4xl overflow-y-auto rounded-t-2xl bg-white p-3 shadow-2xl sm:max-h-[90vh] sm:rounded-2xl sm:p-6"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="product-comparison-title" className="text-lg font-bold text-[var(--ink)]">
                  Compare products
                </h2>
                <p className="mt-1 text-xs text-[var(--muted)]">
                  Review these products side by side.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                aria-label="Close comparison"
                className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-[var(--muted)] hover:bg-stone-100 hover:text-[var(--ink)]"
              >
                <X size={19} />
              </button>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-2 sm:gap-4">
              {selectedProducts.map((product) => {
                const productId = getProductId(product);
                const image = getFirstImage(product.image);
                return (
                  <article key={productId} className="min-w-0 rounded-xl border border-stone-200 p-2.5 sm:p-4">
                    {image && (
                      <img
                        src={getCloudinaryDeliveryUrl(image, { width: 320 })}
                        alt=""
                        className="mb-2 aspect-[4/3] w-full rounded-lg bg-stone-100 object-cover"
                      />
                    )}
                    <Link
                      to={`/product/${productId}`}
                      onClick={() => setIsOpen(false)}
                      className="line-clamp-2 text-xs font-bold leading-4 text-[var(--ink)] underline decoration-stone-300 underline-offset-2 hover:text-[var(--accent)] sm:text-sm"
                    >
                      {product.name}
                    </Link>
                    <p className="mt-1 text-[10px] text-[var(--muted)] sm:text-xs">
                      {product.subCategory || "Product"}
                    </p>
                  </article>
                );
              })}
            </div>

            <div className="mt-3 divide-y divide-stone-200 rounded-xl border border-stone-200">
              {features.map(({ label, value }) => (
                <section key={label} aria-label={label} className="p-3 sm:p-4">
                  <h3 className="mb-2 text-[10px] font-bold uppercase tracking-[0.1em] text-[var(--muted)] sm:text-xs">
                    {label}
                  </h3>
                  <div className="grid grid-cols-2 gap-2 sm:gap-4">
                    {selectedProducts.map((product) => {
                      const result = value(product);
                      return (
                        <div key={getProductId(product)} className="min-w-0 break-words text-xs text-[var(--ink)] sm:text-sm">
                          {Array.isArray(result) ? (
                            result.length ? (
                              <ul className="list-inside list-disc space-y-1">
                                {result.map((item, index) => <li key={`${item}-${index}`}>{item}</li>)}
                              </ul>
                            ) : <span className="text-[var(--muted)]">Not listed</span>
                          ) : result}
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
            <p className="mt-3 text-[10px] leading-4 text-[var(--muted)]">
              Product tier is a classification; review each garment&apos;s details before choosing.
            </p>
          </section>
        </div>
      )}
    </>
  );
};

export default ProductComparison;
