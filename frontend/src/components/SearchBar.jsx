/* eslint-disable no-unused-vars */
import React, { useContext } from "react";
import { ShopContext } from "../context/ShopContext";
import { useLocation, useNavigate } from "react-router-dom";
import { Search, X } from "lucide-react";

const SearchBar = () => {
  const { search, setSearch, showSearch, setShowSearch } = useContext(ShopContext);
  const location = useLocation();
  const navigate = useNavigate();

  const handleInputChange = (e) => {
    setSearch(e.target.value);
    if (!location.pathname.includes("shop") && !location.pathname.includes("collection")) {
      navigate("/shop");
    }
  };

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    if (!location.pathname.includes("shop") && !location.pathname.includes("collection")) {
      navigate("/shop");
    }
  };

  const handleClose = () => {
    setShowSearch(false);
    setSearch("");
  };

  if (!showSearch) return null;

  return (
    <div className="relative z-30 border-b border-[var(--line)] bg-[var(--paper)] px-3 py-3 sm:px-6 sm:py-4">
      <div className="mx-auto flex w-full max-w-3xl items-center gap-2 sm:gap-3">
        <form
          role="search"
          onSubmit={handleSearchSubmit}
          className="storefront-search-form flex min-h-12 min-w-0 flex-1 items-center gap-2 rounded-full border border-transparent px-3 transition-[border-color,box-shadow] duration-200 sm:gap-3 sm:px-4"
        >
          <input
            value={search}
            onChange={handleInputChange}
            className="storefront-search-input min-w-0 flex-1 bg-transparent py-2 text-sm text-[var(--ink)] placeholder:text-[var(--muted)]"
            type="text"
            placeholder="Search..."
            aria-label="Search products"
            enterKeyHint="go"
            autoFocus
          />
          <button
            type="submit"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--muted)] transition-colors hover:text-[var(--ink)]"
            aria-label="Search"
          >
            <Search size={19} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </form>
        <button
          onClick={handleClose}
          className="icon-button inline-flex h-11 w-11 shrink-0 rounded-full border border-[var(--line)] bg-white transition-colors hover:border-[var(--accent)] hover:bg-[var(--stone)]"
          aria-label="Close search"
        >
          <X size={18} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};

export default SearchBar;
