/* eslint-disable react/prop-types */
import { useEffect, useMemo, useState } from "react";
import axios from "axios";
import { Link } from "react-router-dom";
import { X } from "lucide-react";

const getProductId = (product) => String(product?._id || product?.id || "");
const getPoints = (points) => (
  Array.isArray(points) ? points.filter((point) => typeof point === "string" && point.trim()) : []
);

const ProductComparison = ({ product, backendUrl, currency }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [products, setProducts] = useState([]);
  const [selectedId, setSelectedId] = useState("");
  const [comparedProduct, setComparedProduct] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);
  const [hasNextPage, setHasNextPage] = useState(false);

  const productId = getProductId(product);
  const currentSubcategory = String(product?.subCategory || "").trim();
  const selectedProduct = useMemo(
    () => products.find((candidate) => getProductId(candidate) === selectedId),
    [products, selectedId]
  );

  useEffect(() => {
    if (!isOpen || !currentSubcategory) return undefined;
    let active = true;
    setIsLoading(true);
    setError("");
    axios.get(`${backendUrl}/api/product/list`, {
      params: {
        subcategory: currentSubcategory,
        subcategoryExact: true,
        page,
        limit: 50,
      },
    }).then((response) => {
      if (!response.data?.success) {
        throw new Error(response.data?.message || "Unable to load products for comparison.");
      }
      if (!active) return;
      const matchingProducts = (response.data.products || []).filter((candidate) =>
        getProductId(candidate) !== productId &&
        String(candidate.subCategory || "").trim().toLowerCase() === currentSubcategory.toLowerCase()
      );
      setProducts((current) => page === 1
        ? matchingProducts
        : [...current, ...matchingProducts.filter((candidate) =>
          !current.some((item) => getProductId(item) === getProductId(candidate))
        )]);
      setHasNextPage(Boolean(response.data.pagination?.hasNextPage));
    }).catch((requestError) => {
      if (active) setError(requestError.response?.data?.message || requestError.message || "Unable to load products for comparison.");
    }).finally(() => {
      if (active) setIsLoading(false);
    });
    return () => {
      active = false;
    };
  }, [backendUrl, currentSubcategory, isOpen, page, productId]);

  const openComparison = () => {
    setProducts([]);
    setSelectedId("");
    setComparedProduct(null);
    setPage(1);
    setIsOpen(true);
  };

  const closeComparison = () => setIsOpen(false);

  return (
    <section className="mt-5 rounded-2xl border border-stone-200 bg-white p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-gray-900">Garment details</h2>
          <p className="mt-1 text-xs text-gray-500">Tier is a product classification. Compare the details and listed highlights to find what suits you.</p>
        </div>
        <button
          type="button"
          onClick={openComparison}
          disabled={!currentSubcategory}
          className="min-h-10 rounded-lg bg-[var(--ink)] px-4 py-2 text-xs font-bold uppercase tracking-wide text-white transition-colors hover:bg-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          Compare same type
        </button>
      </div>
      {(getPoints(product?.pros).length > 0 || getPoints(product?.cons).length > 0) && (
        <div className="mt-4 grid gap-4 border-t border-stone-100 pt-4 sm:grid-cols-2">
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wide text-emerald-800">Pros</h3>
            {getPoints(product?.pros).length ? (
              <ul className="mt-2 list-inside list-disc space-y-1 text-xs leading-5 text-gray-700">
                {getPoints(product.pros).map((point, index) => <li key={`${point}-${index}`}>{point}</li>)}
              </ul>
            ) : <p className="mt-2 text-xs text-gray-400">Not listed</p>}
          </div>
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wide text-amber-800">Cons</h3>
            {getPoints(product?.cons).length ? (
              <ul className="mt-2 list-inside list-disc space-y-1 text-xs leading-5 text-gray-700">
                {getPoints(product.cons).map((point, index) => <li key={`${point}-${index}`}>{point}</li>)}
              </ul>
            ) : <p className="mt-2 text-xs text-gray-400">Not listed</p>}
          </div>
        </div>
      )}

      {isOpen && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-3 sm:p-6"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeComparison();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="product-comparison-title"
            className="max-h-[90vh] w-full max-w-4xl overflow-y-auto rounded-2xl bg-white p-4 shadow-2xl sm:p-6"
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 id="product-comparison-title" className="text-lg font-bold text-gray-900">Compare {currentSubcategory} garments</h2>
                <p className="mt-1 text-xs text-gray-500">Choose another published product from this exact subcategory.</p>
              </div>
              <button type="button" onClick={closeComparison} aria-label="Close comparison" className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-gray-600 hover:bg-stone-100">
                <X size={18} />
              </button>
            </div>

            <div className="mt-5 flex flex-col gap-3 sm:flex-row">
              <label className="min-w-0 flex-1 text-xs font-semibold text-gray-700">
                Product to compare
                <select
                  value={selectedId}
                  onChange={(event) => {
                    setSelectedId(event.target.value);
                    setComparedProduct(null);
                  }}
                  className="mt-1.5 h-11 w-full rounded-lg border border-stone-300 bg-white px-3 text-sm"
                  disabled={isLoading && products.length === 0}
                >
                  <option value="">Select a product</option>
                  {products.map((candidate) => (
                    <option key={getProductId(candidate)} value={getProductId(candidate)}>{candidate.name}</option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={!selectedProduct}
                onClick={() => setComparedProduct(selectedProduct)}
                className="mt-auto min-h-11 rounded-lg bg-[var(--ink)] px-5 text-xs font-bold uppercase tracking-wide text-white hover:bg-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                Compare products
              </button>
            </div>
            {isLoading && <p role="status" className="mt-3 text-xs text-gray-500">Loading matching garments...</p>}
            {error && <p role="alert" className="mt-3 text-xs font-semibold text-red-700">{error}</p>}
            {!isLoading && !error && products.length === 0 && (
              <p className="mt-4 rounded-lg bg-stone-50 p-4 text-sm text-gray-600">No other published garments were found in this subcategory.</p>
            )}
            {hasNextPage && (
              <button
                type="button"
                disabled={isLoading}
                onClick={() => setPage((current) => current + 1)}
                className="mt-3 text-xs font-bold text-[var(--accent)] underline underline-offset-2 disabled:opacity-50"
              >
                Load more matching products
              </button>
            )}

            {comparedProduct && (
              <div className="mt-6 overflow-x-auto rounded-xl border border-stone-200">
                <table className="w-full min-w-[560px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="bg-stone-50">
                      <th className="w-28 border-b border-stone-200 p-3 font-semibold text-gray-500">Feature</th>
                      {[product, comparedProduct].map((item) => (
                        <th key={getProductId(item)} className="border-b border-stone-200 p-3 align-top">
                          <Link to={`/product/${getProductId(item)}`} onClick={closeComparison} className="font-bold text-gray-900 underline decoration-stone-300 underline-offset-2 hover:text-[var(--accent)]">
                            {item.name}
                          </Link>
                          <p className="mt-1 text-[10px] font-medium text-gray-500">{item.subCategory}</p>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <th className="border-b border-stone-100 p-3 font-semibold text-gray-600">Tier</th>
                      {[product, comparedProduct].map((item) => (
                        <td key={getProductId(item)} className="border-b border-stone-100 p-3">
                          {item.tier ? <span className="inline-flex rounded-full border border-stone-300 bg-stone-50 px-2.5 py-1 font-bold text-gray-800">Tier {item.tier}</span> : "Not assigned"}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <th className="border-b border-stone-100 p-3 font-semibold text-gray-600">Price</th>
                      {[product, comparedProduct].map((item) => (
                        <td key={getProductId(item)} className="border-b border-stone-100 p-3 font-semibold text-gray-900">
                          {currency}{Number(item.price || 0).toLocaleString()}
                        </td>
                      ))}
                    </tr>
                    {["pros", "cons"].map((field) => (
                      <tr key={field}>
                        <th className="border-b border-stone-100 p-3 align-top font-semibold capitalize text-gray-600">{field}</th>
                        {[product, comparedProduct].map((item) => {
                          const points = getPoints(item[field]);
                          return (
                            <td key={getProductId(item)} className="border-b border-stone-100 p-3 align-top">
                              {points.length ? (
                                <ul className="list-inside list-disc space-y-1">
                                  {points.map((point, index) => <li key={`${point}-${index}`}>{point}</li>)}
                                </ul>
                              ) : <span className="text-gray-400">Not listed</span>}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                    <tr>
                      <th className="p-3 align-top font-semibold text-gray-600">Sizes</th>
                      {[product, comparedProduct].map((item) => (
                        <td key={getProductId(item)} className="p-3 align-top">
                          {Array.isArray(item.sizes) ? item.sizes.join(", ") : "Not listed"}
                        </td>
                      ))}
                    </tr>
                  </tbody>
                </table>
                <p className="border-t border-stone-100 px-3 py-2 text-[10px] text-gray-500">
                  Tier is a product classification and is not a substitute for reviewing each garment&apos;s details.
                </p>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
};

export default ProductComparison;
