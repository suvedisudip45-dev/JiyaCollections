/* eslint-disable react/prop-types */
import { useContext, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import axios from "axios";
import { ArrowRight, LoaderCircle } from "lucide-react";
import { ShopContext } from "../context/ShopContext";
import ProductItem from "../components/ProductItem";
import SeoHead from "../components/SeoHead";

const CollectionCard = ({ collection }) => (
  <Link
    to={`/collections/${collection.slug}`}
    className="group relative flex min-h-72 overflow-hidden rounded-2xl bg-stone-200 shadow-sm"
  >
    {(collection.cardImage || collection.bannerImage) ? (
      <img
        src={collection.cardImage || collection.bannerImage}
        alt=""
        loading="lazy"
        className="absolute inset-0 h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
      />
    ) : (
      <div className="absolute inset-0 bg-gradient-to-br from-stone-300 to-stone-500" />
    )}
    <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/20 to-transparent" />
    <div className="relative z-10 mt-auto w-full p-5 text-white sm:p-7">
      <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-white/75">
        {collection.type === "COLLABORATION" ? "Collaboration" : collection.type === "HANDMADE" ? "Handmade" : "The edit"}
      </p>
      <h2 className="mt-2 text-2xl font-bold tracking-tight sm:text-3xl">{collection.name}</h2>
      {collection.description && (
        <p className="mt-2 line-clamp-2 max-w-xl text-sm leading-relaxed text-white/80">{collection.description}</p>
      )}
      <span className="mt-4 inline-flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em]">
        Explore collection <ArrowRight size={14} />
      </span>
    </div>
  </Link>
);

const StorefrontCollections = () => {
  const { slug } = useParams();
  const { backendUrl } = useContext(ShopContext);
  const [collections, setCollections] = useState([]);
  const [collection, setCollection] = useState(null);
  const [products, setProducts] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [page, setPage] = useState(1);
  const [category, setCategory] = useState("");
  const [loadingCollections, setLoadingCollections] = useState(true);
  const [loadingProducts, setLoadingProducts] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (slug) return undefined;
    let active = true;
    setLoadingCollections(true);
    setError("");
    axios.get(`${backendUrl}/api/storefront-collections`)
      .then((response) => {
        if (!response.data?.success) throw new Error(response.data?.message || "Unable to load collections.");
        if (active) setCollections(response.data.collections || []);
      })
      .catch((requestError) => {
        if (active) setError(requestError.response?.data?.message || requestError.message || "Unable to load collections.");
      })
      .finally(() => {
        if (active) setLoadingCollections(false);
      });
    return () => {
      active = false;
    };
  }, [backendUrl, slug]);

  useEffect(() => {
    if (!slug) return undefined;
    let active = true;
    setCollection(null);
    setProducts([]);
    setPagination(null);
    setPage(1);
    setCategory("");
    setError("");
    axios.get(`${backendUrl}/api/storefront-collections/${encodeURIComponent(slug)}`)
      .then((response) => {
        if (!response.data?.success) throw new Error(response.data?.message || "Collection not found.");
        if (active) setCollection(response.data.collection);
      })
      .catch((requestError) => {
        if (active) setError(requestError.response?.data?.message || requestError.message || "Collection not found.");
      });
    return () => {
      active = false;
    };
  }, [backendUrl, slug]);

  useEffect(() => {
    if (!slug || !collection) return undefined;
    let active = true;
    setLoadingProducts(true);
    axios.get(`${backendUrl}/api/product/list`, {
      params: {
        page,
        limit: 12,
        collection: slug,
        category: category || undefined,
      },
    })
      .then((response) => {
        if (!response.data?.success) throw new Error(response.data?.message || "Unable to load collection products.");
        if (!active) return;
        setProducts((current) => page === 1
          ? response.data.products || []
          : [...current, ...(response.data.products || [])]);
        setPagination(response.data.pagination || null);
      })
      .catch((requestError) => {
        if (active) setError(requestError.response?.data?.message || requestError.message || "Unable to load collection products.");
      })
      .finally(() => {
        if (active) setLoadingProducts(false);
      });
    return () => {
      active = false;
    };
  }, [backendUrl, category, collection, page, slug]);

  if (!slug) {
    return (
      <div className="storefront-section space-y-8 py-8 sm:py-12">
        <SeoHead
          title="Collections | Pokhara Threads"
          description="Explore collaboration drops, handmade clothing, and curated edits at Pokhara Threads."
          path="/collections"
        />
        <header className="max-w-2xl">
          <p className="eyebrow mb-3">The collection room</p>
          <h1 className="text-3xl font-bold tracking-tight text-[var(--ink)] sm:text-5xl">Collections</h1>
          <p className="mt-3 text-sm leading-relaxed text-[var(--muted)]">
            Explore collaborations, handmade pieces, and curated edits. Product categories and inventory remain part of the same store.
          </p>
        </header>
        {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</p>}
        {loadingCollections ? (
          <div className="flex items-center gap-2 py-12 text-sm text-[var(--muted)]"><LoaderCircle className="h-4 w-4 animate-spin" /> Loading collections...</div>
        ) : collections.length ? (
          <div className="grid gap-5 md:grid-cols-2">
            {collections.map((item) => <CollectionCard key={item.id} collection={item} />)}
          </div>
        ) : !error ? (
          <p className="rounded-xl border border-[var(--line)] bg-white p-5 text-sm text-[var(--muted)]">New collections are coming soon.</p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="storefront-section space-y-8 py-6 sm:py-10">
      <SeoHead
        title={`${collection?.name || "Collection"} | Pokhara Threads`}
        description={collection?.description || `Shop ${collection?.name || "this collection"} at Pokhara Threads.`}
        path={`/collections/${slug}`}
        image={collection?.bannerImage || collection?.cardImage || ""}
      />
      <Link to="/collections" className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-[0.12em] text-[var(--muted)] hover:text-[var(--ink)]">
        <span aria-hidden="true">←</span> All collections
      </Link>
      {collection && (
        <header className="relative flex min-h-[260px] items-end overflow-hidden rounded-2xl bg-stone-300 p-6 text-white sm:min-h-[360px] sm:p-10">
          {(collection.bannerImage || collection.cardImage) && (
            <img src={collection.bannerImage || collection.cardImage} alt="" className="absolute inset-0 h-full w-full object-cover" />
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/30 to-black/5" />
          <div className="relative z-10 max-w-3xl">
            <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-white/75">
              {collection.type === "COLLABORATION" ? "Collaboration" : collection.type === "HANDMADE" ? "Handmade" : "Curated collection"}
            </p>
            <h1 className="mt-2 text-3xl font-bold tracking-tight sm:text-5xl">{collection.name}</h1>
            {collection.description && <p className="mt-3 max-w-2xl text-sm leading-relaxed text-white/85">{collection.description}</p>}
          </div>
        </header>
      )}

      {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</p>}
      {collection && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <p className="text-sm text-[var(--muted)]">{pagination?.total ?? products.length} pieces</p>
            <div className="flex flex-wrap gap-2" aria-label="Filter by category">
              {[
                ["", "All"],
                ["Men", "Men"],
                ["Women", "Women"],
                ["Unisex", "Unisex"],
              ].map(([value, label]) => (
                <button
                  key={value || "all"}
                  type="button"
                  onClick={() => {
                    if (category !== value) {
                      setProducts([]);
                      setPage(1);
                      setCategory(value);
                    }
                  }}
                  className={`rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${
                    category === value
                      ? "border-[var(--ink)] bg-[var(--ink)] text-white"
                      : "border-[var(--line)] bg-white text-[var(--muted)] hover:text-[var(--ink)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {products.length ? (
            <div className="grid grid-cols-2 gap-x-3 gap-y-7 sm:grid-cols-3 sm:gap-x-5 lg:grid-cols-4">
              {products.map((product) => (
                <ProductItem
                  key={product._id}
                  {...product}
                  id={product._id}
                  collections={product.collections}
                />
              ))}
            </div>
          ) : !loadingProducts && !error ? (
            <p className="rounded-xl border border-[var(--line)] bg-white p-5 text-sm text-[var(--muted)]">No products in this collection yet.</p>
          ) : null}
          {loadingProducts && <div className="flex justify-center py-4"><LoaderCircle className="h-5 w-5 animate-spin text-[var(--muted)]" /></div>}
          {pagination?.hasNextPage && !loadingProducts && (
            <div className="text-center">
              <button
                type="button"
                onClick={() => setPage((current) => current + 1)}
                className="rounded-full border border-[var(--line)] px-5 py-2.5 text-xs font-bold uppercase tracking-[0.12em] text-[var(--ink)] hover:border-[var(--ink)]"
              >
                Load more
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default StorefrontCollections;
