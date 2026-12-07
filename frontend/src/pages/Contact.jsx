import { useContext } from "react";
import { assets } from "../assets/assets";
import { ShopContext } from "../context/ShopContext";
import SeoHead from "../components/SeoHead";
import { getStorefrontName } from "../constants/storefrontContent";

const Contact = () => {
  const { storefrontContent } = useContext(ShopContext);
  const storeName = getStorefrontName(storefrontContent);
  const contactPhone = storefrontContent?.contactPhone?.trim() || "";
  const contactEmail = storefrontContent?.contactEmail?.trim() || "";

  return (
    <div>
      <SeoHead
        title={`Contact ${storeName} | Clothing Store in Nepal`}
        description={`Contact ${storeName} for help with clothing, product availability and orders in Nepal.`}
        path="/contact"
      />
      <div className="text-center text-2xl pt-10 border-t">
        <h1 className="font-display text-3xl font-bold tracking-tight text-[var(--ink)]">
          Contact {storeName}
        </h1>
      </div>

      <div className="my-10 flex flex-col justify-center md:flex-row gap-10 mb-28">
        <img
          className="w-full md:max-w-[480px]"
          src={assets.contact_img}
          alt=""
        />
        <div className="flex flex-col justify-center items-start gap-6">
          <p className="font-semibold text-xl text-gray-600">Customer enquiries</p>
          <p className="max-w-md text-gray-500">
            For questions about clothing, product availability or an order, contact {storeName} using the details below.
          </p>
          {contactPhone && <a className="text-gray-600 underline underline-offset-4" href={`tel:${contactPhone}`}>{contactPhone}</a>}
          {contactEmail && <a className="text-gray-600 underline underline-offset-4" href={`mailto:${contactEmail}`}>{contactEmail}</a>}
          {!contactPhone && !contactEmail && (
            <p className="text-sm text-gray-500">Contact details will be published here soon.</p>
          )}
        </div>
      </div>
    </div>
  );
};

export default Contact;
