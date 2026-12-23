import { useContext } from "react";
import { Link, useLocation } from "react-router-dom";
import { ShopContext } from "../context/ShopContext";
import { getStorefrontName } from "../constants/storefrontContent";
import SeoHead from "../components/SeoHead";
import { cleanSeoText } from "../utils/seo";

const LegalPolicyPage = () => {
  const { storefrontContent } = useContext(ShopContext);
  const { pathname } = useLocation();
  const isTerms = pathname === "/terms-and-conditions";
  const policy = isTerms
    ? storefrontContent?.termsAndConditions
    : storefrontContent?.privacyPolicy;
  const title = policy?.title || (isTerms ? "Terms & Conditions" : "Privacy Policy");
  const path = isTerms ? "/terms-and-conditions" : "/privacy-policy";
  const storeName = getStorefrontName(storefrontContent);
  const description = cleanSeoText(
    isTerms
      ? policy?.notice || `Terms and conditions for ${storeName}.`
      : policy?.content || `Privacy policy for ${storeName}.`
  );

  return (
    <article className="storefront-section mx-auto max-w-4xl py-10 sm:py-14">
      <SeoHead title={`${title} | ${storeName}`} description={description} path={path} />
      <header className="mb-8 border-b border-[#d9d6cc] pb-6">
        <p className="eyebrow mb-3">{storeName}</p>
        <h1 className="font-display text-3xl font-bold tracking-tight text-[var(--ink)] sm:text-4xl">
          {title}
        </h1>
        {isTerms && policy?.subtitle && (
          <p className="mt-2 text-sm text-[#77776e]">{policy.subtitle}</p>
        )}
      </header>

      {isTerms ? (
        <div className="space-y-6 text-sm leading-7 text-[#55554f]">
          {policy?.notice && (
            <p className="whitespace-pre-wrap rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-900">
              {policy.notice}
            </p>
          )}
          {(policy?.conditions || []).map((condition, index) => (
            <section key={`${condition.title}-${index}`}>
              <h2 className="mb-2 text-base font-bold text-[var(--ink)]">
                {index + 1}. {condition.title}
              </h2>
              <p className="whitespace-pre-wrap">{condition.description}</p>
            </section>
          ))}
        </div>
      ) : (
        <div className="space-y-5 whitespace-pre-wrap text-sm leading-7 text-[#55554f]">
          {policy?.content}
          <p className="border-t border-[#d9d6cc] pt-5">
            For privacy questions or requests, contact us through our{" "}
            <Link className="font-semibold underline" to="/contact">Contact page</Link>
            {storefrontContent?.contactEmail && (
              <>
                , at{" "}
                <a className="font-semibold underline" href={`mailto:${storefrontContent.contactEmail}`}>
                  {storefrontContent.contactEmail}
                </a>
              </>
            )}
            {storefrontContent?.contactPhone && (
              <>
                {" "}or{" "}
                <a className="font-semibold underline" href={`tel:${storefrontContent.contactPhone}`}>
                  {storefrontContent.contactPhone}
                </a>
              </>
            )}
            .
          </p>
        </div>
      )}

      <nav aria-label="Legal policies" className="mt-10 flex flex-wrap gap-x-6 gap-y-2 border-t border-[#d9d6cc] pt-5 text-sm font-semibold">
        <Link className="underline underline-offset-4" to="/terms-and-conditions">Terms &amp; Conditions</Link>
        <Link className="underline underline-offset-4" to="/privacy-policy">Privacy Policy</Link>
      </nav>
    </article>
  );
};

export default LegalPolicyPage;
