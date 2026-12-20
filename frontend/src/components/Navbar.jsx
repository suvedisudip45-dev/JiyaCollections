import { useContext, useEffect, useState } from "react";
import { assets } from "../assets/assets";
import { Link, NavLink, useLocation } from "react-router-dom";
import { ShopContext } from "../context/ShopContext";
import { getStorefrontName } from "../constants/storefrontContent";
import { Heart, Menu, Moon, Search, ShoppingBag, Sun, UserRound, X } from "lucide-react";
import axios from "axios";
import { revokeAuthSession } from "../auth/tokenStorage";
import NotificationBell from "./NotificationBell";

const Navbar = () => {
  const [visible, setVisible] = useState(false);
  const [isScrolled, setIsScrolled] = useState(false);
  const [activeMobileCategory, setActiveMobileCategory] = useState("");
  const [activeDesktopCategory, setActiveDesktopCategory] = useState("");
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [mobileAccountMenuOpen, setMobileAccountMenuOpen] = useState(false);
  const location = useLocation();
  const {
    setShowSearch,
    getCartCount,
    navigate,
    token,
    setToken,
    setCartItems,
    backendUrl,
    platformFeatures,
    storefrontContent,
    theme,
    toggleTheme,
  } = useContext(ShopContext);

  const [navigationGroups, setNavigationGroups] = useState([]);

  useEffect(() => {
    const updateScrollState = () => setIsScrolled(window.scrollY > 8);

    updateScrollState();
    window.addEventListener("scroll", updateScrollState, { passive: true });
    return () => window.removeEventListener("scroll", updateScrollState);
  }, []);

  useEffect(() => {
    if (!visible) return undefined;

    const previousOverflow = document.body.style.overflow;
    const closeOnEscape = (event) => {
      if (event.key === "Escape") setVisible(false);
    };

    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [visible]);

  useEffect(() => {
    setAccountMenuOpen(false);
    setMobileAccountMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const fetchNavigationOptions = async () => {
      try {
        const response = await axios.get(`${backendUrl}/api/category/navigation`);
        setNavigationGroups(response.data.success ? response.data.navigation || [] : []);
      } catch (error) {
        console.error("Unable to load storefront navigation options:", error);
        setNavigationGroups([]);
      }
    };

    fetchNavigationOptions();
  }, [backendUrl]);

  const categoryLinks = navigationGroups;

  const collectionDirectoryUrl = (group) =>
    `/combo-bundles?category=${encodeURIComponent(group.name)}&categoryId=${encodeURIComponent(group.id)}`;

  useEffect(() => {
    if (categoryLinks.length && !categoryLinks.some((group) => group.name === activeMobileCategory)) {
      setActiveMobileCategory(categoryLinks[0].name);
    }
  }, [categoryLinks, activeMobileCategory]);

  const activeMobileGroup = categoryLinks.find((group) => group.name === activeMobileCategory) || categoryLinks[0];
  const announcement = storefrontContent || {};
  const announcementMessages = (Array.isArray(announcement.announcements)
    ? announcement.announcements
    : [announcement.announcementPrimary, announcement.announcementSecondary])
    .filter((message) => typeof message === "string" && message.trim());
  const storeName = getStorefrontName(storefrontContent);
  const logoImage = theme === "dark"
    ? announcement.logoImageDark || announcement.logoImageLight || announcement.logoImage
    : announcement.logoImageLight || announcement.logoImage;

  const handleSearchClick = () => {
    setShowSearch(true);
    if (!location.pathname.includes("shop") && !location.pathname.includes("collection")) {
      navigate("/shop");
    }
  };

  const handleAccountClick = () => {
    if (window.matchMedia("(max-width: 639px)").matches) {
      setMobileAccountMenuOpen((current) => !current);
      setAccountMenuOpen(false);
      return;
    }
    setAccountMenuOpen((current) => !current);
    setMobileAccountMenuOpen(false);
  };

  const logout = async () => {
    await revokeAuthSession(backendUrl);
    localStorage.removeItem("cartItems");
    setToken("");
    setCartItems({});
    navigate("/login");
  };


  return (
    <>
      {announcementMessages.length > 0 && (
        <div className="announcement-bar" aria-label="Store announcements">
          <div className="announcement-track">
            {[1, 2].map((copy) => (
              <span className="announcement-copy" key={copy} aria-hidden={copy === 2}>
                {announcementMessages.map((message, index) => (
                  <span className="inline-flex items-center gap-4" key={`${index}-${message}`}>
                    {index > 0 && <b>•</b>}
                    {message}
                  </span>
                ))}
              </span>
            ))}
          </div>
        </div>
      )}
      <nav className={`storefront-nav border-b border-[var(--line)] font-medium ${isScrolled ? "is-scrolled" : ""}`}>
        <div className="mx-auto flex max-w-[1440px] items-center justify-between px-2 py-2 sm:px-8 lg:px-12">
      <Link to={"/"} className="z-10 flex min-w-0 items-center gap-2 sm:gap-3" aria-label={`${storeName} home`}>
        {logoImage
          ? <img src={logoImage} className="w-20 min-[320px]:w-28 sm:w-36" alt={storeName} />
          : <span className="max-w-[38vw] truncate font-display text-base font-bold tracking-tight text-[var(--ink)] sm:max-w-none sm:text-xl">{storeName}</span>}
        <span className="hidden border-l border-[var(--line)] pl-3 text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--muted)] sm:block">
          Kathmandu / Nepal
        </span>
      </Link>

      {/* Desktop Navigation Links */}
      <ul className="hidden gap-4 text-[11px] font-bold uppercase tracking-[0.12em] text-[var(--ink)] xl:flex">
        {categoryLinks.map((group) => (
          <li
            key={group.name}
            className="relative"
            onMouseEnter={() => setActiveDesktopCategory(group.name)}
            onMouseLeave={() => setActiveDesktopCategory("")}
            onFocus={() => setActiveDesktopCategory(group.name)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) {
                setActiveDesktopCategory("");
              }
            }}
          >
            <NavLink
              to={`/shop?category=${encodeURIComponent(group.name)}`}
              aria-expanded={activeDesktopCategory === group.name}
              className="block whitespace-nowrap py-2 transition-colors hover:text-[var(--accent)] focus:text-[var(--accent)]"
            >
              {group.name.toUpperCase()}
            </NavLink>
            <div className={`absolute left-1/2 top-full z-50 w-64 -translate-x-1/2 border border-[var(--line)] bg-[var(--white)] p-5 shadow-xl transition-all duration-200 ${
              activeDesktopCategory === group.name ? "visible opacity-100" : "invisible opacity-0"
            }`}>
              <Link to={`/shop?category=${encodeURIComponent(group.name)}`} className="mb-4 block border-b border-[var(--line)] pb-3 text-[10px] font-bold uppercase tracking-[0.16em] text-[var(--ink)] hover:text-[var(--accent)]">
                Shop {group.name}
              </Link>
              <div className="flex flex-col gap-2">
                {group.subcategories.map((subcategory) => (
                  <Link key={`${group.name}-${subcategory}`} to={`/shop?category=${encodeURIComponent(group.name)}&subcategory=${encodeURIComponent(subcategory)}`} className="text-xs uppercase tracking-[0.06em] text-[var(--muted)] hover:text-[var(--ink)]">
                    {subcategory}
                  </Link>
                ))}
              </div>
              <Link to={collectionDirectoryUrl(group)} className="mt-4 block border-t border-[var(--line)] pt-4 text-xs font-bold uppercase tracking-[0.1em] text-[var(--ink)] hover:text-[var(--accent)]">
                Combo Bundles <span aria-hidden="true">→</span>
              </Link>
            </div>
          </li>
        ))}
        <NavLink to="/shop?category=Unisex" className="whitespace-nowrap py-2 font-extrabold text-[var(--accent)] transition-colors hover:text-[var(--accent-hover)]">
          Unisex
        </NavLink>
        <NavLink to="/collections" className="whitespace-nowrap py-2 transition-colors hover:text-[var(--accent)]">Collections</NavLink>
        <NavLink to="/shop?featured=new" className="py-2 transition-colors hover:text-[var(--accent)]">New Arrivals</NavLink>
        <NavLink to="/shop?featured=bestseller" className="py-2 transition-colors hover:text-[var(--accent)]">Best Sellers</NavLink>
      </ul>

      <div className="z-10 flex items-center gap-1 sm:gap-3">
        <button onClick={handleSearchClick} className="icon-button inline-flex h-8 w-8 min-[320px]:h-11 min-[320px]:w-11" aria-label="Search products">
          <Search size={19} strokeWidth={1.8} />
        </button>
        {token && <NotificationBell />}
        <div
          className="relative"
          onMouseEnter={() => setAccountMenuOpen(true)}
          onMouseLeave={() => setAccountMenuOpen(false)}
        >
          <button onClick={handleAccountClick} className="icon-button inline-flex h-8 w-8 min-[320px]:h-11 min-[320px]:w-11" aria-label="Account menu" aria-expanded={accountMenuOpen}>
            <UserRound size={19} strokeWidth={1.8} />
          </button>
          {accountMenuOpen && (
            <div className="absolute right-0 top-full hidden pt-3 z-50 sm:block">
              <div className="flex w-56 flex-col border border-[var(--line)] bg-[var(--white)] py-2 text-sm text-[var(--muted)] shadow-xl">
                {token ? (
                  <>
                    <Link to="/profile" className="px-4 py-2.5 transition-colors hover:bg-[var(--stone)] hover:text-[var(--ink)]">My Profile</Link>
                    <Link to="/orders" className="px-4 py-2.5 transition-colors hover:bg-[var(--stone)] hover:text-[var(--ink)]">Orders</Link>
                  </>
                ) : (
                  <Link to="/login" className="px-4 py-2.5 font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--stone)]">Login / Register</Link>
                )}
                {(platformFeatures?.marketingCardsEnabled || token) && (
                  <Link to="/marketing-cards" className="px-4 py-2.5 transition-colors hover:bg-[var(--stone)] hover:text-[var(--ink)]">
                    {platformFeatures?.marketingCardsEnabled ? "Card Scan" : "My Rewards"}
                  </Link>
                )}
                <Link to="/about#journal" className="px-4 py-2.5 transition-colors hover:bg-[var(--stone)] hover:text-[var(--ink)]">The Journal</Link>
                <Link to="/about#about-us" className="px-4 py-2.5 transition-colors hover:bg-[var(--stone)] hover:text-[var(--ink)]">About Us</Link>
                <Link to="/contact" className="px-4 py-2.5 transition-colors hover:bg-[var(--stone)] hover:text-[var(--ink)]">Contact</Link>
                <button
                  type="button"
                  onClick={toggleTheme}
                  className="flex items-center justify-between border-t border-[var(--line)] px-4 py-3 text-left font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--stone)]"
                >
                  <span>{theme === "dark" ? "Light theme" : "Dark theme"}</span>
                  {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
                </button>
                {token && (
                  <button type="button" onClick={logout} className="border-t border-[var(--line)] px-4 py-2.5 text-left font-semibold text-[var(--accent)] transition-colors hover:bg-[var(--stone)] hover:text-[var(--ink)]">
                    Logout
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
        <button onClick={() => navigate("/wishlist")} className="icon-button hidden h-8 w-8 md:inline-flex min-[320px]:h-11 min-[320px]:w-11" aria-label="Wishlist">
          <Heart size={19} strokeWidth={1.8} />
        </button>
        <Link to="/cart" className="icon-button relative inline-flex h-8 w-8 min-[320px]:h-11 min-[320px]:w-11" aria-label={`Shopping bag, ${getCartCount()} items`}>
          <ShoppingBag size={20} strokeWidth={1.8} />
          <span className="cart-count">{getCartCount()}</span>
        </Link>
        <button onClick={() => setVisible(true)} className="icon-button inline-flex h-8 w-8 min-[320px]:h-11 min-[320px]:w-11 xl:hidden" aria-label="Open menu">
          <Menu size={21} strokeWidth={1.8} />
        </button>
      </div>
        </div>

      </nav>
      {mobileAccountMenuOpen && (
        <>
          <button
            type="button"
            aria-label="Close account menu"
            className="fixed inset-0 z-[55] bg-black/20 sm:hidden"
            onClick={() => setMobileAccountMenuOpen(false)}
          />
          <div className="fixed right-2 top-[4.25rem] z-[60] w-[min(20rem,calc(100vw-1rem))] border border-[var(--line)] bg-[var(--white)] py-2 text-sm text-[var(--muted)] shadow-xl sm:hidden">
            {token ? (
              <>
                <Link onClick={() => setMobileAccountMenuOpen(false)} to="/profile" className="block px-4 py-3 text-[var(--ink)] hover:bg-[var(--stone)]">My Profile</Link>
                <Link onClick={() => setMobileAccountMenuOpen(false)} to="/orders" className="block px-4 py-3 text-[var(--ink)] hover:bg-[var(--stone)]">Orders</Link>
              </>
            ) : (
              <Link onClick={() => setMobileAccountMenuOpen(false)} to="/login" className="block px-4 py-3 font-semibold text-[var(--ink)] hover:bg-[var(--stone)]">Login / Register</Link>
            )}
            {(platformFeatures?.marketingCardsEnabled || token) && (
              <Link onClick={() => setMobileAccountMenuOpen(false)} to="/marketing-cards" className="block px-4 py-3 hover:bg-[var(--stone)] hover:text-[var(--ink)]">
                {platformFeatures?.marketingCardsEnabled ? "Card Scan" : "My Rewards"}
              </Link>
            )}
            <Link onClick={() => setMobileAccountMenuOpen(false)} to="/about#journal" className="block px-4 py-3 hover:bg-[var(--stone)] hover:text-[var(--ink)]">The Journal</Link>
            <Link onClick={() => setMobileAccountMenuOpen(false)} to="/about#about-us" className="block px-4 py-3 hover:bg-[var(--stone)] hover:text-[var(--ink)]">About Us</Link>
            <Link onClick={() => setMobileAccountMenuOpen(false)} to="/contact" className="block px-4 py-3 hover:bg-[var(--stone)] hover:text-[var(--ink)]">Contact</Link>
            <button
              type="button"
              onClick={toggleTheme}
              className="flex w-full items-center justify-between border-t border-[var(--line)] px-4 py-3 font-semibold text-[var(--ink)] hover:bg-[var(--stone)]"
            >
              <span>{theme === "dark" ? "Use light theme" : "Use dark theme"}</span>
              {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
            </button>
            {token && (
              <button type="button" onClick={logout} className="w-full border-t border-[var(--line)] px-4 py-3 text-left font-semibold text-[var(--accent)] hover:bg-[var(--stone)] hover:text-[var(--ink)]">
                Logout
              </button>
            )}
          </div>
        </>
      )}

      {visible && <button type="button" onClick={() => setVisible(false)} aria-label="Close navigation menu" className="fixed inset-0 z-50 bg-black/45 xl:hidden" />}
      <div
        role="dialog"
        aria-modal="true"
        aria-hidden={!visible}
        aria-label="Store navigation"
        className={`fixed right-0 top-0 z-[60] h-full overflow-x-hidden overflow-y-auto bg-[var(--paper)] shadow-2xl transition-all duration-300 xl:hidden ${visible ? "visible w-full max-w-[390px]" : "invisible pointer-events-none w-0 overflow-hidden"}`}
      >
        <div className="flex items-center justify-between border-b border-[var(--line)] px-5 py-4">
          <button onClick={() => setVisible(false)} className="icon-button inline-flex" aria-label="Close menu"><X size={27} strokeWidth={1.8} /></button>
          <span className="text-xs font-bold uppercase tracking-[0.12em] text-[var(--ink)]">Menu</span>
          <Link to="/cart" onClick={() => setVisible(false)} className="icon-button inline-flex" aria-label="Shopping bag"><ShoppingBag size={23} strokeWidth={1.7} /></Link>
        </div>

        <div className="flex flex-nowrap gap-4 overflow-x-auto border-b border-[var(--line)] px-4 pt-4">
          {categoryLinks.map((group) => (
            <button
              key={group.name}
              type="button"
              onClick={() => setActiveMobileCategory(group.name)}
              className={`min-h-11 shrink-0 border-b-2 px-3 pb-3 text-center text-sm font-extrabold capitalize transition-colors ${activeMobileCategory === group.name ? "border-[var(--accent)] text-[var(--ink)]" : "border-transparent text-[var(--muted)] hover:text-[var(--ink)]"}`}
            >
              {group.name}
            </button>
          ))}
        </div>

        <div className="flex flex-col">
          {activeMobileGroup && (
            <div className="border-b border-[var(--line)]">
              {activeMobileGroup.subcategories.map((subcategory) => (
                <Link key={`${activeMobileGroup.name}-${subcategory}`} onClick={() => setVisible(false)} to={`/shop?category=${encodeURIComponent(activeMobileGroup.name)}&subcategory=${encodeURIComponent(subcategory)}`} className="block border-b border-[var(--line)] px-5 py-5 text-sm uppercase tracking-[0.08em] text-[var(--muted)] hover:text-[var(--ink)]">
                  {subcategory}
                </Link>
              ))}
              <Link onClick={() => setVisible(false)} to={collectionDirectoryUrl(activeMobileGroup)} className="flex items-center justify-between border-b border-[var(--line)] px-5 py-5 text-sm font-bold uppercase tracking-[0.08em] text-[var(--ink)]">
                Combo Bundles <span className="text-xl">→</span>
              </Link>
            </div>
          )}
          <Link onClick={() => setVisible(false)} to="/shop?category=Unisex" className="flex min-h-14 items-center justify-between border-b border-[var(--line)] px-5 py-5 text-sm font-bold uppercase tracking-[0.08em] text-[var(--accent)]">
            <span>Unisex Catalog</span>
            <span className="rounded-sm bg-[var(--accent)]/10 px-2 py-0.5 text-xs font-bold">UNISEX</span>
          </Link>
          <Link onClick={() => setVisible(false)} to="/collections" className="min-h-14 border-b border-[var(--line)] px-5 py-5 text-sm font-bold uppercase tracking-[0.08em] text-[var(--ink)]">
            Collections
          </Link>
          <Link onClick={() => setVisible(false)} to="/shop?featured=bestseller" className="border-b border-[var(--line)] px-5 py-5 text-sm font-medium uppercase tracking-[0.08em] text-[var(--ink)] transition-colors hover:text-[var(--accent)]">
            Best sellers
          </Link>
          <Link onClick={() => setVisible(false)} to="/wishlist" className="min-h-14 border-b border-[var(--line)] px-5 py-5 text-sm font-medium uppercase tracking-[0.08em] text-[var(--ink)] transition-colors hover:text-[var(--accent)]">
            Wishlist
          </Link>
        </div>

        <Link onClick={() => setVisible(false)} to="/shop" className="group relative block aspect-[4/5] overflow-hidden bg-[var(--stone)]">
          <img src={assets.hero_img} alt="Explore the collection" className="h-full w-full object-cover transition duration-700 group-hover:scale-105" />
          <div className="absolute inset-0 bg-gradient-to-t from-black/65 via-black/10 to-transparent" />
          <div className="absolute bottom-7 left-6 text-white">
            <p className="text-2xl font-bold uppercase tracking-[0.08em]">Explore the edit</p>
            <span className="mt-3 inline-flex items-center gap-2 text-xs font-bold uppercase tracking-[0.14em]">Shop now <span className="text-lg">→</span></span>
          </div>
        </Link>
      </div>
    </>
  );
};

export default Navbar;
