/* eslint-disable no-unused-vars */
import React, { useContext } from "react";
import { Link } from "react-router-dom";
import { ShopContext } from "../context/ShopContext";
import { getStorefrontName } from "../constants/storefrontContent";

const Footer = () => {
  const { storefrontContent, theme } = useContext(ShopContext);
  const storeName = getStorefrontName(storefrontContent);
  const logoImage = theme === "dark"
    ? storefrontContent?.logoImageDark || storefrontContent?.logoImageLight || storefrontContent?.logoImage
    : storefrontContent?.logoImageLight || storefrontContent?.logoImage;
  return (
    <footer className="mt-20 border-t border-[#d9d6cc] pt-8 text-sm sm:mt-24 sm:pt-10 lg:mt-28 lg:pt-12">
      <div className="storefront-section storefront-footer-content grid gap-8 pb-8 sm:grid-cols-2 sm:gap-10 sm:pb-10 lg:grid-cols-[2fr_1fr_1fr] lg:gap-12 lg:pb-12">
        <div className="min-w-0">
          {logoImage
            ? <img className="mb-4 w-32 sm:mb-5" src={logoImage} alt={storeName} />
            : <p className="mb-4 font-display text-lg font-bold tracking-tight text-[var(--ink)] sm:mb-5">{storeName}</p>}
          {storefrontContent?.footerDescription?.trim() && (
            <p className="w-full max-w-md text-xs leading-6 text-[#77776e] sm:text-sm sm:leading-7">
              {storefrontContent.footerDescription}
            </p>
          )}
        </div>
        <div className="min-w-0">
          <p className="eyebrow mb-5">Company</p>
          <ul className="flex flex-col gap-3 text-[#77776e]">
            <li><Link to="/" className="transition-colors hover:text-[var(--ink)]">Home</Link></li>
            <li><Link to="/shop" className="transition-colors hover:text-[var(--ink)]">Shop clothing</Link></li>
            <li><Link to="/about" className="transition-colors hover:text-[var(--ink)]">About {storeName}</Link></li>
            <li><Link to="/contact" className="transition-colors hover:text-[var(--ink)]">Contact</Link></li>
            <li><Link to="/terms-and-conditions" className="transition-colors hover:text-[var(--ink)]">Terms &amp; Conditions</Link></li>
            <li><Link to="/privacy-policy" className="transition-colors hover:text-[var(--ink)]">Privacy Policy</Link></li>
            <li>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event("cookie-consent:open"))}
                className="text-left transition-colors hover:text-[var(--ink)]"
              >
                Cookie settings
              </button>
            </li>
          </ul>
        </div>
        <div className="min-w-0">
          <p className="eyebrow mb-5">Get in touch</p>
          <ul className="flex flex-col gap-3 text-[#77776e]">
            {storefrontContent?.contactPhone && (
              <li>
                <a className="transition-colors hover:text-[var(--ink)] focus-visible:underline" href={`tel:${storefrontContent.contactPhone.trim()}`}>
                  {storefrontContent.contactPhone}
                </a>
              </li>
            )}
            {storefrontContent?.contactEmail && (
              <li className="break-all sm:break-normal">
                <a className="transition-colors hover:text-[var(--ink)] focus-visible:underline" href={`mailto:${storefrontContent.contactEmail.trim()}`}>
                  {storefrontContent.contactEmail}
                </a>
              </li>
            )}
          </ul>
        </div>
      </div>
      <div className="border-t border-[#d9d6cc] px-4 sm:px-6">
        <p className="py-5 text-center text-xs text-[#96958c]">
          Copyright 2026 @ {storeName} - All Rights Reserved.
        </p>
      </div>
    </footer>
  );
};

export default Footer;
