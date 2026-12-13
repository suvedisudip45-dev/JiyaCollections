import { createContext, useCallback, useEffect, useState } from "react";
import { toast } from "react-toastify";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import { clearAuthTokens, getAccessToken } from "../auth/tokenStorage";
import { DEFAULT_STOREFRONT_CONTENT } from "../constants/storefrontContent";

export const ShopContext = createContext();

const getInitialTheme = () => {
  const savedTheme = localStorage.getItem("storefront-theme");
  if (savedTheme === "dark" || savedTheme === "light") return savedTheme;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};

const hasValidCustomerPhone = (value) => {
  const digits = String(value || "").replace(/\D/g, "");
  const normalized = digits.replace(/^0+/, "").replace(/^977/, "");
  return /^9[78]\d{8}$/.test(normalized);
};

const ShopContextProvider = (props) => {
  const currency = "Rs ";
  const delivery_fee = 50; // fallback only — dynamic fee is calculateDeliveryFee
  const backendUrl = import.meta.env.VITE_BACKEND_URL;
  const [search, setSearch] = useState("");
  const [showSearch, setShowSearch] = useState(false);
  const [platformFeatures, setPlatformFeatures] = useState(null);
  const [storefrontContent, setStorefrontContent] = useState(DEFAULT_STOREFRONT_CONTENT);
  const [theme, setTheme] = useState(getInitialTheme);
  const [cartItems, setCartItems] = useState({});
  const [products, setProducts] = useState([]);
  const [priceLocation, setPriceLocation] = useState(null);
  const [wishlist, setWishlist] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("wishlist") || "[]");
    } catch {
      return [];
    }
  });
  const [token, setToken] = useState(() => getAccessToken());
  const [customerProfile, setCustomerProfile] = useState(null);
  const [customerContactRequired, setCustomerContactRequired] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    let mounted = true;
    axios.get(`${backendUrl}/api/features`)
      .then((response) => {
        if (mounted && response.data?.success) setPlatformFeatures(response.data.features || {});
      })
      .catch((error) => {
        console.error("Unable to load platform feature settings:", error);
        if (mounted) setPlatformFeatures({});
      });
    return () => {
      mounted = false;
    };
  }, [backendUrl]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("storefront-theme", theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme((current) => current === "dark" ? "light" : "dark");
  };

  useEffect(() => {
    const icons = document.querySelectorAll('link[rel="icon"]');
    const logoImage = theme === "dark"
      ? storefrontContent?.logoImageDark || storefrontContent?.logoImageLight || storefrontContent?.logoImage
      : storefrontContent?.logoImageLight || storefrontContent?.logoImage;
    if (!logoImage) {
      icons.forEach((icon) => icon.remove());
      return;
    }
    const icon = icons[0] || document.createElement("link");
    icon.rel = "icon";
    icon.href = logoImage;
    if (!icon.isConnected) document.head.appendChild(icon);
    icons.forEach((existingIcon) => {
      if (existingIcon !== icon) existingIcon.remove();
    });
  }, [storefrontContent?.logoImage, storefrontContent?.logoImageDark, storefrontContent?.logoImageLight, theme]);

  useEffect(() => {
    let mounted = true;
    axios.get(`${backendUrl}/api/storefront-content`)
      .then((response) => {
        if (!response.data?.success) throw new Error(response.data?.message || "Unable to load storefront content.");
        if (mounted) setStorefrontContent(response.data.content);
      })
      .catch((error) => {
        console.error("Unable to load storefront content:", error);
      });
    return () => {
      mounted = false;
    };
  }, [backendUrl]);

  useEffect(() => {
    const updateToken = (event) => {
      if (event.detail?.accessToken) setToken(event.detail.accessToken);
    };
    const clearToken = () => {
      setToken("");
      setCartItems({});
      setCustomerProfile(null);
      setCustomerContactRequired(false);
      localStorage.removeItem("cartItems");
    };
    window.addEventListener("auth:tokens-updated", updateToken);
    window.addEventListener("auth:tokens-cleared", clearToken);
    return () => {
      window.removeEventListener("auth:tokens-updated", updateToken);
      window.removeEventListener("auth:tokens-cleared", clearToken);
    };
  }, []);

  // Shipping config from backend
  const [shippingConfig, setShippingConfig] = useState({
    sameDistrictFee: 50,
    differentDistrictFee: 120,
    sameProvinceFee: 120,
    differentProvinceFee: 120,
    routeOverrides: [],
    freeShippingMin: 0,
  });

  const fetchShippingConfig = async () => {
    try {
      const res = await axios.get(backendUrl + "/api/shipping/config");
      if (res.data.success && res.data.config) {
        const c = res.data.config;
        setShippingConfig({
          sameDistrictFee: Number(c.sameDistrictFee ?? c.sameCityFee ?? 50),
          differentDistrictFee: Number(c.differentDistrictFee ?? c.differentCityFee ?? 120),
          sameProvinceFee: Number(c.sameProvinceFee ?? c.differentDistrictFee ?? 120),
          differentProvinceFee: Number(c.differentProvinceFee ?? c.differentDistrictFee ?? 120),
          routeOverrides: Array.isArray(c.routeOverrides) ? c.routeOverrides : [],
          freeShippingMin: Number(c.freeShippingMin ?? 0),
        });
      }
    } catch (err) {
      console.warn("Could not fetch shipping config, using defaults.", err.message);
    }
  };

  // Authoritative backend shipping rate calculation
  const calculateShippingRate = useCallback(async (district, province = "", subtotal = 0, items = [], ncmBranch = "", deliveryType = "Door2Door") => {
    try {
      const res = await axios.post(backendUrl + "/api/shipping/calculate", {
        district,
        province,
        subtotal,
        items,
        ncmBranch,
        deliveryType,
      });
      if (res.data.success) {
        return res.data;
      }
      throw new Error(res.data?.message || "Unable to calculate shipping for this delivery location.");
    } catch (err) {
      const responseData = err.response?.data;
      if (responseData?.code !== "INSUFFICIENT_DISTRIBUTOR_STOCK") {
        console.error("Error fetching calculated shipping rate:", err);
      }
      const quoteError = new Error(responseData?.message || err.message || "Unable to calculate shipping for this delivery location.");
      quoteError.code = responseData?.code;
      quoteError.stockShortages = responseData?.stockShortages || [];
      throw quoteError;
    }
  }, [backendUrl]);

  // Backwards compatibility helper for instant display
  const calculateDeliveryFee = (district, subtotal) => {
    const freeMin = Number(shippingConfig.freeShippingMin || 0);
    if (freeMin > 0 && subtotal >= freeMin) return 0;
    const dest = (district || "").trim().toLowerCase();
    const ktmCluster = ["kathmandu", "lalitpur", "bhaktapur"];
    if (dest && ktmCluster.includes(dest)) {
      return shippingConfig.sameDistrictFee;
    }
    return shippingConfig.differentDistrictFee;
  };

  const getMaxStock = (product, size, color) => {
    if (!product) return 0;
    let variants = product.variants;
    if (typeof variants === "string") {
      try {
        variants = JSON.parse(variants);
      } catch (e) {
        variants = [];
      }
    }
    if (Array.isArray(variants) && variants.length > 0) {
      const s = (size || "").trim().toLowerCase();
      const c = (color || "").trim().toLowerCase();

      if (s && c) {
        const matched = variants.find(
          (v) =>
            (v.size || "").trim().toLowerCase() === s &&
            (v.color || "").trim().toLowerCase() === c
        );
        if (matched && matched.quantity !== undefined && matched.quantity !== null) {
          return Math.max(0, Number(matched.quantity));
        }
        return 0; // Specific variant combination does not exist
      } else if (s) {
        const matchingSizes = variants.filter(
          (v) => (v.size || "").trim().toLowerCase() === s
        );
        if (matchingSizes.length > 0) {
          return matchingSizes.reduce((sum, v) => sum + Math.max(0, Number(v.quantity || 0)), 0);
        }
        return 0;
      } else if (c) {
        const matchingColors = variants.filter(
          (v) => (v.color || "").trim().toLowerCase() === c
        );
        if (matchingColors.length > 0) {
          return matchingColors.reduce((sum, v) => sum + Math.max(0, Number(v.quantity || 0)), 0);
        }
        return 0;
      }
      return variants.reduce((sum, v) => sum + Math.max(0, Number(v.quantity || 0)), 0);
    }
    return Math.max(0, Number(product.stockQuantity ?? 0));
  };

  const addToCart = async (itemId, size, color) => {
    if (!size) {
      toast.error("Select Product Size");
      return;
    }
    if (!color) {
      toast.error("Select Product Color");
      return;
    }

    const itemInfo = products.find((product) => product._id === itemId || product.id === itemId);
    const maxStock = getMaxStock(itemInfo, size, color);
    const variantKey = `${size}-${color}`;
    const currentQty = (cartItems[itemId] && cartItems[itemId][variantKey]) || 0;

    if (maxStock <= 0) {
      toast.error("This product/variant is out of stock");
      return;
    }

    if (currentQty + 1 > maxStock) {
      toast.error(`Cannot add more. Only ${maxStock} item${maxStock > 1 ? "s" : ""} available in stock.`);
      return;
    }

    let cartData = structuredClone(cartItems);

    if (cartData[itemId]) {
      if (cartData[itemId][variantKey]) {
        cartData[itemId][variantKey] += 1;
      } else {
        cartData[itemId][variantKey] = 1;
      }
    } else {
      cartData[itemId] = {};
      cartData[itemId][variantKey] = 1;
    }
    setCartItems(cartData);

    if (!token) {
      localStorage.setItem("cartItems", JSON.stringify(cartData));
    }

    toast.success(`Added to cart — ${size} / ${color}`, {
      position: "bottom-right",
      autoClose: 2000,
      hideProgressBar: true,
    });

    if (token) {
      try {
        const response = await axios.post(
          backendUrl + "/api/cart/add",
          { itemId, size, color },
          { headers: { token } }
        );
        if (response.data && !response.data.success) {
          toast.error(response.data.message || "Failed to add to cart");
          // Revert local state
          getUserCart(token);
        }
      } catch (error) {
        console.error("Cart add error:", error);
        toast.error(error.message);
      }
    }
  };

  const getCartCount = () => {
    let totalCount = 0;
    for (const items in cartItems) {
      for (const item in cartItems[items]) {
        try {
          if (cartItems[items][item] > 0) {
            totalCount += cartItems[items][item];
          }
        } catch (error) {
          /* empty */
        }
      }
    }
    return totalCount;
  };

  const toggleWishlist = (itemId) => {
    setWishlist((current) => {
      const next = current.includes(itemId)
        ? current.filter((id) => id !== itemId)
        : [...current, itemId];
      localStorage.setItem("wishlist", JSON.stringify(next));
      return next;
    });
  };

  const updateQuantity = async (itemId, size, color, quantity) => {
    let cartData = structuredClone(cartItems);
    const variantKey = `${size}-${color}`;

    if (quantity > 0) {
      const itemInfo = products.find((product) => product._id === itemId || product.id === itemId);
      const maxStock = getMaxStock(itemInfo, size, color);
      if (maxStock <= 0) {
        toast.error("This product/variant is out of stock");
        quantity = 0;
      } else if (quantity > maxStock) {
        toast.error(`Only ${maxStock} item${maxStock > 1 ? "s" : ""} available in stock`);
        quantity = maxStock;
      }
    }

    if (quantity <= 0) {
      if (cartData[itemId]) {
        delete cartData[itemId][variantKey];
        if (Object.keys(cartData[itemId]).length === 0) {
          delete cartData[itemId];
        }
      }
    } else {
      if (!cartData[itemId]) {
        cartData[itemId] = {};
      }
      cartData[itemId][variantKey] = quantity;
    }

    setCartItems(cartData);

    if (!token) {
      localStorage.setItem("cartItems", JSON.stringify(cartData));
    }

    if (token) {
      try {
        const response = await axios.post(
          backendUrl + "/api/cart/update",
          { itemId, size, color, quantity },
          { headers: { token } }
        );
        if (response.data && !response.data.success) {
          toast.error(response.data.message || "Failed to update cart");
          getUserCart(token);
        }
      } catch (error) {
        console.error("Cart update error:", error);
        toast.error(error.message);
      }
    }
  };

  const getCartAmount = () => {
    let totalAmount = 0;
    for (const items in cartItems) {
      let itemsInfo = products.find((product) => product._id === items);
      if (!itemsInfo) continue;
      for (const item in cartItems[items]) {
        try {
          if (cartItems[items][item] > 0) {
            const effectivePrice = itemsInfo.discount > 0
              ? Math.round(itemsInfo.price * (1 - itemsInfo.discount / 100))
              : itemsInfo.price;
            totalAmount += effectivePrice * cartItems[items][item];
          }
        } catch (error) {
          // empty
        }
      }
    }
    return totalAmount;
  };

  const getProductsData = useCallback(async (locationOverride = priceLocation, { signal } = {}) => {
    try {
      const response = await axios.get(backendUrl + "/api/product/list", {
        params: locationOverride?.province && locationOverride?.district
          ? { limit: 50, province: locationOverride.province, district: locationOverride.district }
          : { limit: 50 },
        signal,
      });
      if (response.data.success) {
        setProducts(response.data.products);
      } else {
        toast.error(response.data.message);
      }
    } catch (error) {
      if (axios.isCancel(error)) return;
      console.log(error);
      toast.error(error.message);
    }
  }, [backendUrl, priceLocation]);

  const resolveLocationPrices = async ({ items, province, district, ncmBranch = "" }) => {
    const response = await axios.post(backendUrl + "/api/product/resolve-prices", {
      items,
      province,
      district,
      ncmBranch,
    });
    if (!response.data?.success) {
      throw new Error(response.data?.message || "Unable to verify location pricing");
    }
    return response.data;
  };

  const fetchDefaultPriceLocation = useCallback(async (userToken) => {
    if (!userToken) {
      setPriceLocation(null);
      setCustomerProfile(null);
      setCustomerContactRequired(false);
      return false;
    }
    try {
      const response = await axios.get(`${backendUrl}/api/user/profile`, { headers: { token: userToken } });
      const user = response.data?.user;
      if (!response.data?.success || !user) return false;
      setCustomerProfile(user);
      const hasContactPhone = hasValidCustomerPhone(user.phone);
      setCustomerContactRequired(!hasContactPhone);
      if (!hasContactPhone) {
        setPriceLocation(null);
        return false;
      }
      let addresses = user?.addresses || [];
      if (typeof addresses === "string") {
        try { addresses = JSON.parse(addresses); } catch { addresses = []; }
      }
      const address = Array.isArray(addresses) ? addresses[0] : null;
      const province = address?.province || address?.state || "";
      const district = address?.district || "";
      if (province && district) {
        setPriceLocation({
          province,
          district,
          ncmBranch: address?.ncmBranch || address?.city || "",
        });
      } else {
        setPriceLocation(null);
      }
      return true;
    } catch {
      setPriceLocation(null);
      return false;
    }
  }, [backendUrl]);

  const getUserCart = useCallback(async (userToken) => {
    if (!userToken) return;
    try {
      // Check if there are local guest items to sync with user account
      const storedGuestCart = localStorage.getItem("cartItems");
      let guestCartObj = null;
      if (storedGuestCart) {
        try {
          guestCartObj = JSON.parse(storedGuestCart);
        } catch (e) {
          guestCartObj = null;
        }
      }

      if (guestCartObj && Object.keys(guestCartObj).length > 0) {
        const syncRes = await axios.post(
          backendUrl + "/api/cart/sync",
          { localCart: guestCartObj },
          { headers: { token: userToken } }
        );
        if (syncRes.data.success) {
          localStorage.removeItem("cartItems");
        }
      }

      const response = await axios.post(
        backendUrl + "/api/cart/get",
        {},
        { headers: { token: userToken } }
      );
      if (response.data.success) {
        setCartItems(response.data.cartData || {});
      } else {
        const msg = (response.data.message || "").toLowerCase();
        if (
          msg.includes("not authorized") ||
          msg.includes("jwt") ||
          msg.includes("user not found") ||
          msg.includes("invalid token")
        ) {
          // Clear stale or expired token so app reflects logged out state
          clearAuthTokens();
          setToken("");
        }
      }
    } catch (error) {
      console.error("Error fetching user cart:", error);
    }
  }, [backendUrl, setToken]);

  useEffect(() => {
    fetchShippingConfig();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    getProductsData(priceLocation, { signal: controller.signal });
    return () => controller.abort();
  }, [getProductsData, priceLocation]);

  const cartProductIds = Object.entries(cartItems)
    .filter(([, variants]) => Object.values(variants || {}).some((quantity) => Number(quantity) > 0))
    .map(([productId]) => productId);
  const cartProductIdsKey = cartProductIds.join(",");

  useEffect(() => {
    if (!cartProductIdsKey) return undefined;
    const controller = new AbortController();
    let active = true;
    const requestedIds = cartProductIdsKey.split(",");
    const fetchCartProducts = async () => {
      try {
        const productPages = await Promise.all(
          Array.from({ length: Math.ceil(requestedIds.length / 50) }, (_, index) =>
            axios.get(`${backendUrl}/api/product/list`, {
              params: {
                ids: requestedIds.slice(index * 50, (index + 1) * 50).join(","),
                limit: 50,
              },
              signal: controller.signal,
            })
          )
        );
        if (!active) return;
        const cartProducts = productPages.flatMap((response) => {
          if (!response.data?.success) {
            throw new Error(response.data?.message || "Unable to verify cart products.");
          }
          return response.data.products || [];
        });
        const availableProductIds = new Set(
          cartProducts.map((product) => product._id || product.id)
        );
        const removedProductIds = requestedIds.filter((productId) => !availableProductIds.has(productId));

        setProducts((currentProducts) => {
          const mergedProducts = [...currentProducts];
          let changed = false;
          cartProducts.forEach((product) => {
            const productId = product._id || product.id;
            if (productId && !mergedProducts.some((entry) => (entry._id || entry.id) === productId)) {
              mergedProducts.push(product);
              changed = true;
            }
          });
          return changed ? mergedProducts : currentProducts;
        });

        if (removedProductIds.length > 0) {
          setCartItems((currentCart) => {
            const nextCart = { ...currentCart };
            removedProductIds.forEach((productId) => delete nextCart[productId]);
            if (!token) localStorage.setItem("cartItems", JSON.stringify(nextCart));
            return nextCart;
          });
          toast.info("Unavailable products were removed from your cart.");
        }
      } catch (error) {
        if (active && !axios.isCancel(error)) {
          console.error("Unable to verify products saved in the cart:", error);
        }
      }
    };

    fetchCartProducts();
    return () => {
      active = false;
      controller.abort();
    };
  }, [backendUrl, cartProductIdsKey, token]);

  useEffect(() => {
    const storedToken = getAccessToken();
    if (storedToken) {
      setToken(storedToken);
    } else {
      setPriceLocation(null);
      const storedCart = localStorage.getItem("cartItems");
      if (storedCart) {
        try {
          setCartItems(JSON.parse(storedCart));
        } catch (e) {
          console.error(e);
        }
      }
    }
  }, []);

  useEffect(() => {
    if (token) {
      const initializeCustomerSession = async () => {
        if (await fetchDefaultPriceLocation(token)) await getUserCart(token);
      };
      initializeCustomerSession();
    } else {
      setPriceLocation(null);
      setCustomerProfile(null);
      setCustomerContactRequired(false);
    }
  }, [token, fetchDefaultPriceLocation, getUserCart]);

  const value = {
    products,
    priceLocation,
    setPriceLocation,
    resolveLocationPrices,
    currency,
    delivery_fee,
    shippingConfig,
    calculateDeliveryFee,
    calculateShippingRate,
    search,
    setSearch,
    showSearch,
    setShowSearch,
    cartItems,
    addToCart,
    setCartItems,
    getCartCount,
    updateQuantity,
    getCartAmount,
    navigate,
    backendUrl,
    platformFeatures,
    storefrontContent,
    theme,
    toggleTheme,
    setStorefrontContent,
    setToken,
    token,
    customerProfile,
    setCustomerProfile,
    customerContactRequired,
    setCustomerContactRequired,
    getMaxStock,
    getProductsData,
    getUserCart,
    refreshCustomerProfile: fetchDefaultPriceLocation,
    wishlist,
    toggleWishlist,
  };

  return (
    <ShopContext.Provider value={value}>{props.children}</ShopContext.Provider>
  );
};

export default ShopContextProvider;
