export const DEFAULT_STORE_NAME = "Pokhara Threads";

export const getStorefrontName = (content) => (
  typeof content?.storeName === "string" && content.storeName.trim()
    ? content.storeName.trim()
    : DEFAULT_STORE_NAME
);

export const DEFAULT_STOREFRONT_CONTENT = {
  storeName: DEFAULT_STORE_NAME,
  announcementPrimary: "Free shipping on orders over Rs 3,000",
  announcementSecondary: "Made for everyday movement",
  announcements: ["Free shipping on orders over Rs 3,000", "Made for everyday movement"],
  logoImage: "",
  footerDescription: "",
  contactPhone: "",
  contactEmail: "",
  heroCarousel: [
    { id: "shop-men", title: "Shop Men", description: "Refined essentials and easy layers, made for everyday confidence.", image: "", mobileImage: "" },
    { id: "shop-women", title: "Shop Women", description: "Considered pieces and effortless fits, made to feel like you.", image: "", mobileImage: "" },
    { id: "new-in-store", title: "New in Store", description: "Meet the latest arrivals: thoughtful style, easy to make your own.", image: "", mobileImage: "" },
    { id: "featured-product", title: "Featured Product", description: "A considered design, selected to become a favorite in your rotation.", image: "", mobileImage: "" },
  ],
  aboutPage: {
    image: "",
    title: "About Us",
    description: "",
    missionTitle: "Our Mission",
    missionDescription: "",
    whyTitle: "Why Choose Us",
    whyCards: [
      {
        title: "Quality Assurance:",
        description: "",
      },
      {
        title: "Convenience:",
        description: "",
      },
      {
        title: "Exceptional Customer Service:",
        description: "",
      },
    ],
  },
  termsAndConditions: {
    title: "Terms & Conditions",
    subtitle: "Customer Agreement & Policies",
    notice: "By creating an account, browsing our store, or placing an order, you agree to be bound by the terms, conditions, and policies set forth below.",
    conditions: [
      {
        title: "Account Registration & User Security",
        description: "When registering for an account, you agree to provide accurate, current, and complete information (including your legal first name, last name, email address, and mobile phone number). You are solely responsible for safeguarding your login credentials and for all activities that occur under your account.",
      },
      {
        title: "Products, Pricing & Stock Availability",
        description: "We make every effort to display the colors, fabrics, and sizes of our products accurately. Prices and stock availability are subject to change without prior notice. Products in your cart are not reserved until checkout is completed.",
      },
      {
        title: "Ordering, Checkout & Payment",
        description: "When placing an order using Cash on Delivery (COD), you enter into a binding purchase contract. We reserve the right to cancel any order in the event of suspected fraudulent activity, stock discrepancies, or delivery restrictions.",
      },
      {
        title: "Product-Specific Returns & Exchanges",
        description: "Return and exchange eligibility periods vary by product. Check each product page and your order history for the applicable deadline and item-specific conditions.",
      },
      {
        title: "Verified Customer Reviews & Community Conduct",
        description: "Customer reviews may only be submitted by verified purchasers who have ordered the item. Reviews must remain respectful, factual, and free from abusive language, spam, or promotional material. Store administrators reserve full rights to moderate, approve, or remove inappropriate reviews.",
      },
      {
        title: "Privacy & Data Protection",
        description: "Your personal data, contact information, and purchase history are securely handled and will never be sold to third parties. We use your contact details solely for order processing, delivery updates, and customer support.",
      },
    ],
  },
  privacyPolicy: {
    title: "Privacy Policy",
    content: [
      "Information we collect",
      "When you create an account or place an order, we collect the details you provide, such as your name, email address, phone number, delivery address, and order information. If you choose Google sign-in and grant the requested permissions, we receive your Google account name and email address and any additional profile details you authorize, such as your phone number or gender.",
      "How we use information",
      "We use this information to create and secure your account, process payments and orders, arrange delivery, provide customer support, prevent fraud, and meet legal obligations. Google profile information is used only for sign-in and the account details you choose to provide; it is not sold or used for advertising.",
      "When information is shared",
      "We share only information needed to operate the service with Google for authentication, payment providers to process transactions, delivery providers to fulfill orders, and service providers that host and secure our systems. We may also disclose information when required by law or to protect customers and the service.",
      "Retention and security",
      "We keep account and transaction information for as long as needed to provide the service and comply with legal, accounting, and security obligations. We use reasonable safeguards to protect personal information, but no internet transmission or storage system can be guaranteed to be completely secure.",
      "Cookies and browser storage",
      "We use necessary browser storage for sign-in, security, cart, and core portal functions, and to remember your consent choice. Each portal stores its choice on your device for up to 180 days; choices do not automatically transfer between portals. Optional analytics and marketing technologies remain disabled unless you enable them in Cookie settings. You can change your choice at any time using the Cookie settings control.",
      "Your choices",
      "You may ask us to correct or delete personal information associated with your account, subject to records we must retain by law. You may decline optional Google profile permissions and provide those details directly where needed. Contact us using the email or phone number shown on this website to make a privacy request.",
    ].join("\n\n"),
  },
  benefits: [
    {
      image: "",
      title: "",
      description: "",
    },
    {
      image: "",
      title: "",
      description: "",
    },
    {
      image: "",
      title: "",
      description: "",
    },
  ],
};
