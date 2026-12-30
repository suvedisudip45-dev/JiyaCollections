/* eslint-disable react/prop-types */
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import axios from "axios";

const backendUrl = String(import.meta.env.VITE_BACKEND_URL || "").replace(/\/+$/, "");
const DEFAULT_BRANDING = { storeName: "Pokhara Threads", logoImage: "" };
const BrandingContext = createContext(null);

export const BrandingProvider = ({ children }) => {
  const [branding, setBranding] = useState(DEFAULT_BRANDING);

  const refreshBranding = useCallback(async () => {
    try {
      const response = await axios.get(`${backendUrl}/api/storefront-content`);
      if (!response.data?.success || !response.data.content) {
        throw new Error(response.data?.message || "Platform branding could not be loaded.");
      }
      setBranding({
        storeName: typeof response.data.content.storeName === "string" && response.data.content.storeName.trim()
          ? response.data.content.storeName.trim()
          : DEFAULT_BRANDING.storeName,
        logoImage: response.data.content.logoImage || "",
      });
    } catch (error) {
      console.error("Unable to load platform branding:", error);
    }
  }, []);

  useEffect(() => {
    refreshBranding();
    window.addEventListener("storefront-branding-updated", refreshBranding);
    return () => window.removeEventListener("storefront-branding-updated", refreshBranding);
  }, [refreshBranding]);

  useEffect(() => {
    document.title = `${branding.storeName} Admin Panel`;
    const icons = document.querySelectorAll('link[rel="icon"]');
    if (!branding.logoImage) {
      icons.forEach((icon) => icon.remove());
      return;
    }
    const icon = icons[0] || document.createElement("link");
    icon.rel = "icon";
    icon.href = branding.logoImage;
    if (!icon.isConnected) document.head.appendChild(icon);
    icons.forEach((existingIcon) => {
      if (existingIcon !== icon) existingIcon.remove();
    });
  }, [branding]);

  return (
    <BrandingContext.Provider value={{ ...branding, refreshBranding }}>
      {children}
    </BrandingContext.Provider>
  );
};

export const useBranding = () => {
  const branding = useContext(BrandingContext);
  if (!branding) throw new Error("useBranding must be used inside BrandingProvider");
  return branding;
};
