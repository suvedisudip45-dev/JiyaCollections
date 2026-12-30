import { createHash } from "node:crypto";
import { prisma } from "../config/db.js";

export const DEFAULT_HERO_CAROUSEL = Object.freeze([
  {
    id: "shop-men",
    title: "Shop Men",
    description: "Refined essentials and easy layers, made for everyday confidence.",
    image: "",
    mobileImage: "",
  },
  {
    id: "shop-women",
    title: "Shop Women",
    description: "Considered pieces and effortless fits, made to feel like you.",
    image: "",
    mobileImage: "",
  },
  {
    id: "new-in-store",
    title: "New in Store",
    description: "Meet the latest arrivals: thoughtful style, easy to make your own.",
    image: "",
    mobileImage: "",
  },
  {
    id: "featured-product",
    title: "Featured Product",
    description: "A considered design, selected to become a favorite in your rotation.",
    image: "",
    mobileImage: "",
  },
].map((slide) => Object.freeze(slide)));

const LEGACY_DEFAULT_EXPLORE_SLIDES = [
  {
    title: "Quiet Confidence",
    description: "Timeless silhouettes that go further, without the fuss.",
  },
  {
    title: "Everyday, Elevated",
    description: "Easy-to-wear pieces with a polished finish.",
  },
  {
    title: "Find Your Own Fit",
    description: "Fresh proportions and thoughtful details, made to move with you.",
  },
  {
    title: "The Considered Wardrobe",
    description: "Build a wardrobe you love, one good piece at a time.",
  },
];

export const DEFAULT_STOREFRONT_CONTENT = Object.freeze({
  storeName: "Pokhara Threads",
  announcementPrimary: "Free shipping on orders over Rs 3,000",
  announcementSecondary: "Made for everyday movement",
  announcements: ["Free shipping on orders over Rs 3,000", "Made for everyday movement"],
  logoImage: "",
  logoImageLight: "",
  logoImageDark: "",
  footerDescription: "",
  contactPhone: "",
  contactEmail: "",
  heroCarousel: DEFAULT_HERO_CAROUSEL,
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
        description: "When placing an order via Cash on Delivery (COD) or other electronic payment methods, you enter into a binding purchase contract. We reserve the right to cancel any order in the event of suspected fraudulent activity, stock discrepancies, or delivery restrictions.",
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
});

const LEGACY_STOREFRONT_NAMES = ["Haven", "Aashrit Corner", "Aama Clothings Inc."];

const normalizeHeroCarousel = (slides) => {
  if (
    !Array.isArray(slides)
    || slides.length < DEFAULT_HERO_CAROUSEL.length
    || slides.length > DEFAULT_HERO_CAROUSEL.length + 4
  ) {
    return DEFAULT_HERO_CAROUSEL.map((slide) => ({ ...slide }));
  }
  const fixedSlides = DEFAULT_HERO_CAROUSEL.map((defaultSlide, index) => {
    const slide = slides[index];
    if (!slide || typeof slide !== "object") return { ...defaultSlide };
    return {
      id: defaultSlide.id,
      title: typeof slide.title === "string" ? slide.title : defaultSlide.title,
      description: typeof slide.description === "string" ? slide.description : defaultSlide.description,
      image: typeof slide.image === "string" ? slide.image : defaultSlide.image,
      mobileImage: typeof slide.mobileImage === "string" ? slide.mobileImage : defaultSlide.mobileImage,
    };
  });
  const exploreSlides = slides.slice(DEFAULT_HERO_CAROUSEL.length)
    .filter((slide, index) => {
      if (!slide || typeof slide !== "object") return false;
      if (slide.custom === true) return true;
      const legacyDefault = LEGACY_DEFAULT_EXPLORE_SLIDES[index];
      return (typeof slide.image === "string" && Boolean(slide.image.trim()))
        || (typeof slide.mobileImage === "string" && Boolean(slide.mobileImage.trim()))
        || slide.title !== legacyDefault?.title
        || slide.description !== legacyDefault?.description;
    })
    .slice(0, 4)
    .map((slide, index) => ({
      id: `explore-${index + 1}`,
      custom: true,
      title: typeof slide.title === "string" ? slide.title : `Explore Shop ${index + 1}`,
      description: typeof slide.description === "string" ? slide.description : "",
      image: typeof slide.image === "string" ? slide.image : "",
      mobileImage: typeof slide.mobileImage === "string" ? slide.mobileImage : "",
    }));
  return [...fixedSlides, ...exploreSlides];
};

const normalizeAnnouncementMessages = (config) => {
  const legacyMessages = [config?.announcementPrimary, config?.announcementSecondary]
    .filter((message) => typeof message === "string" && message.trim());
  const messages = Array.isArray(config?.announcements)
    ? config.announcements
    : legacyMessages.length
      ? legacyMessages
      : DEFAULT_STOREFRONT_CONTENT.announcements;
  return messages
    .filter((message) => typeof message === "string")
    .map((message) => message.trim())
    .filter(Boolean);
};

const normalizeContent = (config) => {
  const announcements = normalizeAnnouncementMessages(config);
  const legacyLogo = config?.logoImage ?? DEFAULT_STOREFRONT_CONTENT.logoImage;
  const configuredStoreName = config?.storeName;
  return {
    storeName: LEGACY_STOREFRONT_NAMES.includes(configuredStoreName)
      ? DEFAULT_STOREFRONT_CONTENT.storeName
      : configuredStoreName ?? DEFAULT_STOREFRONT_CONTENT.storeName,
    announcementPrimary: announcements[0] ?? "",
    announcementSecondary: announcements[1] ?? "",
    announcements,
    logoImage: legacyLogo,
    logoImageLight: config?.logoImageLight ?? legacyLogo,
    logoImageDark: config?.logoImageDark ?? legacyLogo,
    footerDescription: config?.footerDescription ?? DEFAULT_STOREFRONT_CONTENT.footerDescription,
    contactPhone:
      config?.contactPhone && config.contactPhone !== "+1-8515-56789"
        ? config.contactPhone
        : DEFAULT_STOREFRONT_CONTENT.contactPhone,
    contactEmail:
      config?.contactEmail && config.contactEmail !== "contact@aamacollections.com"
        ? config.contactEmail
        : DEFAULT_STOREFRONT_CONTENT.contactEmail,
    heroCarousel: normalizeHeroCarousel(config?.heroCarousel),
    aboutPage: config?.aboutPage && typeof config.aboutPage === "object"
      ? { ...DEFAULT_STOREFRONT_CONTENT.aboutPage, ...config.aboutPage }
      : DEFAULT_STOREFRONT_CONTENT.aboutPage,
    termsAndConditions: config?.termsAndConditions && typeof config.termsAndConditions === "object"
      ? { ...DEFAULT_STOREFRONT_CONTENT.termsAndConditions, ...config.termsAndConditions }
      : DEFAULT_STOREFRONT_CONTENT.termsAndConditions,
    privacyPolicy: config?.privacyPolicy && typeof config.privacyPolicy === "object"
      ? { ...DEFAULT_STOREFRONT_CONTENT.privacyPolicy, ...config.privacyPolicy }
      : DEFAULT_STOREFRONT_CONTENT.privacyPolicy,
    benefits: Array.isArray(config?.benefits) && config.benefits.length === 3
      ? config.benefits
      : DEFAULT_STOREFRONT_CONTENT.benefits,
  };
};

const replaceTermsStoreName = (terms, oldNames, storeName) => {
  const names = [...new Set(oldNames.filter((name) => typeof name === "string" && name && name !== storeName))];
  const replace = (value) => names.reduce(
    (result, name) => result.split(name).join(storeName),
    value,
  );
  return {
    ...terms,
    subtitle: replace(terms.subtitle),
    notice: replace(terms.notice),
    conditions: terms.conditions.map((condition) => ({
      ...condition,
      title: replace(condition.title),
      description: replace(condition.description),
    })),
  };
};

const canonicalize = (value) => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalize(value[key])])
    );
  }
  return value;
};

export const getTermsAndConditionsVersion = (terms) => createHash("sha256")
  .update(JSON.stringify(canonicalize(terms)))
  .digest("hex");

export const getStorefrontContent = async (client = prisma) => {
  const config = await client.storefrontContentConfig.findUnique({
    where: { id: "default" },
    select: {
      storeName: true,
      announcementPrimary: true,
      announcementSecondary: true,
      announcements: true,
      logoImage: true,
      logoImageLight: true,
      logoImageDark: true,
      footerDescription: true,
      contactPhone: true,
      contactEmail: true,
      heroCarousel: true,
      benefits: true,
      aboutPage: true,
      termsAndConditions: true,
      privacyPolicy: true,
    },
  });
  const content = normalizeContent(config);
  content.termsAndConditions = replaceTermsStoreName(
    normalizeTermsAndConditions(content.termsAndConditions),
    [DEFAULT_STOREFRONT_CONTENT.storeName, ...LEGACY_STOREFRONT_NAMES],
    content.storeName,
  );
  content.privacyPolicy = normalizePrivacyPolicy(content.privacyPolicy);
  return {
    ...content,
    termsVersion: getTermsAndConditionsVersion(content.termsAndConditions),
  };
};

export const recordCustomerTermsAcceptance = async ({
  client = prisma,
  customerId,
  accepted,
  termsVersion,
  ipAddress,
  userAgent,
  source,
}) => {
  if (accepted !== true || typeof termsVersion !== "string" || !/^[a-f0-9]{64}$/i.test(termsVersion)) {
    const error = new Error("You must accept the current Terms & Conditions to continue.");
    error.status = 400;
    error.code = "TERMS_ACCEPTANCE_REQUIRED";
    throw error;
  }
  if (!["SELF_SERVICE", "SOCIAL_PROFILE_ACTIVATION"].includes(source)) {
    const error = new Error("Terms & Conditions acceptance source is invalid.");
    error.status = 400;
    error.code = "INVALID_TERMS_ACCEPTANCE_SOURCE";
    throw error;
  }

  const config = await client.storefrontContentConfig.findUnique({
    where: { id: "default" },
    select: { storeName: true, termsAndConditions: true },
  });
  const storeName = LEGACY_STOREFRONT_NAMES.includes(config?.storeName)
    ? DEFAULT_STOREFRONT_CONTENT.storeName
    : config?.storeName ?? DEFAULT_STOREFRONT_CONTENT.storeName;
  const termsSnapshot = replaceTermsStoreName(
    normalizeTermsAndConditions(
      config?.termsAndConditions ?? DEFAULT_STOREFRONT_CONTENT.termsAndConditions
    ),
    [DEFAULT_STOREFRONT_CONTENT.storeName, ...LEGACY_STOREFRONT_NAMES],
    storeName,
  );
  const currentVersion = getTermsAndConditionsVersion(termsSnapshot);
  if (termsVersion.toLowerCase() !== currentVersion) {
    const error = new Error("The Terms & Conditions have changed. Please review and accept the current version.");
    error.status = 409;
    error.code = "TERMS_VERSION_CHANGED";
    throw error;
  }

  return client.customerTermsAcceptance.create({
    data: {
      customerId,
      termsVersion: currentVersion,
      termsSnapshot,
      ipAddress: typeof ipAddress === "string" ? ipAddress.slice(0, 64) : null,
      userAgent: typeof userAgent === "string" ? userAgent.slice(0, 512) : null,
      source,
    },
  });
};

const requireText = (value, label, maxLength, allowBlank = true, preserveWhitespace = false) => {
  if (typeof value !== "string" || value.length > maxLength) {
    const error = new Error(`${label} must be a text value no longer than ${maxLength} characters.`);
    error.status = 400;
    error.code = "INVALID_STOREFRONT_CONTENT";
    throw error;
  }
  const normalized = value.trim();
  if (!allowBlank && !normalized) {
    const error = new Error(`${label} is required.`);
    error.status = 400;
    error.code = "INVALID_STOREFRONT_CONTENT";
    throw error;
  }
  return preserveWhitespace ? value : normalized;
};

export const updateStorefrontContent = async (content, client = prisma) => {
  if (!content || typeof content !== "object" || !Array.isArray(content.benefits) || content.benefits.length !== 3) {
    const error = new Error("Storefront content must include exactly three benefit cards.");
    error.status = 400;
    error.code = "INVALID_STOREFRONT_CONTENT";
    throw error;
  }

  const heroCarousel = Object.hasOwn(content, "heroCarousel")
    ? normalizeHeroCarouselForSave(content.heroCarousel)
    : undefined;
  const announcementInput = Object.hasOwn(content, "announcements")
    ? content.announcements
    : [
      content.announcementPrimary ?? DEFAULT_STOREFRONT_CONTENT.announcementPrimary,
      content.announcementSecondary ?? DEFAULT_STOREFRONT_CONTENT.announcementSecondary,
    ];
  if (!Array.isArray(announcementInput)) {
    const error = new Error("Announcements must be provided as a list.");
    error.status = 400;
    error.code = "INVALID_STOREFRONT_CONTENT";
    throw error;
  }
  const announcements = announcementInput
    .map((message, index) => requireText(message, `Announcement ${index + 1}`, 180))
    .filter(Boolean);
  const existing = await client.storefrontContentConfig.findUnique({
    where: { id: "default" },
    select: { storeName: true, privacyPolicy: true },
  });
  const requestedStoreName = content.storeName ?? existing?.storeName ?? DEFAULT_STOREFRONT_CONTENT.storeName;
  const storeName = requireText(
    LEGACY_STOREFRONT_NAMES.includes(requestedStoreName)
      ? DEFAULT_STOREFRONT_CONTENT.storeName
      : requestedStoreName,
    "Store name",
    120,
    false,
  );
  const previousStoreName = existing?.storeName ?? DEFAULT_STOREFRONT_CONTENT.storeName;
  const normalizedTerms = normalizeTermsAndConditions(content.termsAndConditions);
  const termsAndConditions = replaceTermsStoreName(
    normalizedTerms,
    [previousStoreName, DEFAULT_STOREFRONT_CONTENT.storeName, ...LEGACY_STOREFRONT_NAMES],
    storeName,
  );
  const privacyPolicy = normalizePrivacyPolicy(
    content.privacyPolicy ?? existing?.privacyPolicy ?? DEFAULT_STOREFRONT_CONTENT.privacyPolicy
  );
  const data = {
    storeName,
    announcementPrimary: announcements[0] ?? "",
    announcementSecondary: announcements[1] ?? "",
    announcements,
    logoImage: requireText(content.logoImage ?? "", "Storefront logo image", 2048),
    logoImageLight: requireText(content.logoImageLight ?? content.logoImage ?? "", "Light-theme logo image", 2048),
    logoImageDark: requireText(content.logoImageDark ?? content.logoImage ?? "", "Dark-theme logo image", 2048),
    footerDescription: requireText(content.footerDescription, "Footer description", 5000, true, true),
    contactPhone: requireText(content.contactPhone, "Contact phone", 80),
    contactEmail: requireText(content.contactEmail, "Contact email", 254),
    aboutPage: normalizeAboutPage(content.aboutPage),
    termsAndConditions: normalizeTermsAndConditions(termsAndConditions),
    privacyPolicy,
    benefits: content.benefits.map((benefit, index) => {
      if (!benefit || typeof benefit !== "object") {
        const error = new Error(`Benefit card ${index + 1} is invalid.`);
        error.status = 400;
        error.code = "INVALID_STOREFRONT_CONTENT";
        throw error;
      }
      const image = requireText(benefit.image ?? "", `Benefit card ${index + 1} image`, 2048);
      if (image && !/^https:\/\//i.test(image)) {
        const error = new Error(`Benefit card ${index + 1} image must use a secure URL.`);
        error.status = 400;
        error.code = "INVALID_STOREFRONT_CONTENT";
        throw error;
      }
      return {
        image,
        title: requireText(benefit.title, `Benefit card ${index + 1} title`, 80),
        description: requireText(benefit.description, `Benefit card ${index + 1} description`, 240),
      };
    }),
  };
  for (const [field, label] of [
    ["logoImage", "Storefront logo"],
    ["logoImageLight", "Light-theme logo"],
    ["logoImageDark", "Dark-theme logo"],
  ]) {
    if (data[field] && !/^https:\/\//i.test(data[field])) {
      const error = new Error(`${label} image must use a secure URL.`);
      error.status = 400;
      error.code = "INVALID_STOREFRONT_CONTENT";
      throw error;
    }
  }
  if (data.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.contactEmail)) {
    const error = new Error("Contact email must be a valid email address.");
    error.status = 400;
    error.code = "INVALID_STOREFRONT_CONTENT";
    throw error;
  }

  const saved = await client.storefrontContentConfig.upsert({
    where: { id: "default" },
    create: { id: "default", ...data, heroCarousel: heroCarousel ?? DEFAULT_HERO_CAROUSEL },
    update: { ...data, ...(heroCarousel ? { heroCarousel } : {}) },
    select: {
      storeName: true,
      announcementPrimary: true,
      announcementSecondary: true,
      announcements: true,
      logoImage: true,
      logoImageLight: true,
      logoImageDark: true,
      footerDescription: true,
      contactPhone: true,
      contactEmail: true,
      heroCarousel: true,
      benefits: true,
      aboutPage: true,
      termsAndConditions: true,
      privacyPolicy: true,
    },
  });
  return normalizeContent(saved);
};

const normalizeHeroCarouselForSave = (slides) => {
  const maxSlides = DEFAULT_HERO_CAROUSEL.length + 4;
  if (
    !Array.isArray(slides)
    || slides.length < DEFAULT_HERO_CAROUSEL.length
    || slides.length > maxSlides
  ) {
    const error = new Error(`Homepage carousel must include its ${DEFAULT_HERO_CAROUSEL.length} fixed slides and no more than four optional slides.`);
    error.status = 400;
    error.code = "INVALID_STOREFRONT_CONTENT";
    throw error;
  }

  const normalizeSlide = (slide, index, expectedId, custom = false) => {
    if (!slide || typeof slide !== "object" || slide.id !== expectedId || (custom && slide.custom !== true)) {
      const error = new Error(`Homepage carousel slide ${index + 1} is invalid.`);
      error.status = 400;
      error.code = "INVALID_STOREFRONT_CONTENT";
      throw error;
    }
    const image = requireText(slide.image ?? "", `Homepage carousel slide ${index + 1} image`, 2048);
    const mobileImage = requireText(
      slide.mobileImage ?? "",
      `Homepage carousel slide ${index + 1} mobile image`,
      2048,
    );
    for (const [label, value] of [["image", image], ["mobile image", mobileImage]]) {
      if (value && !/^https:\/\//i.test(value)) {
        const error = new Error(`Homepage carousel slide ${index + 1} ${label} must use a secure URL.`);
        error.status = 400;
        error.code = "INVALID_STOREFRONT_CONTENT";
        throw error;
      }
    }
    return {
      id: expectedId,
      title: requireText(slide.title, `Homepage carousel slide ${index + 1} title`, 80, false),
      description: requireText(slide.description, `Homepage carousel slide ${index + 1} description`, 240),
      image,
      mobileImage,
      ...(custom ? { custom: true } : {}),
    };
  };
  const fixedSlides = DEFAULT_HERO_CAROUSEL.map((slide, index) => (
    normalizeSlide(slides[index], index, slide.id)
  ));
  const exploreSlides = slides.slice(DEFAULT_HERO_CAROUSEL.length).map((slide, index) => (
    normalizeSlide(
      slide,
      DEFAULT_HERO_CAROUSEL.length + index,
      `explore-${index + 1}`,
      true,
    )
  ));
  return [...fixedSlides, ...exploreSlides];
};

const normalizeTermsAndConditions = (terms) => {
  if (!terms || typeof terms !== "object" || !Array.isArray(terms.conditions) || terms.conditions.length > 50) {
    const error = new Error("Terms & Conditions must contain a list of no more than 50 conditions.");
    error.status = 400;
    error.code = "INVALID_STOREFRONT_CONTENT";
    throw error;
  }

  return {
    title: requireText(terms.title, "Terms & Conditions title", 120, false),
    subtitle: requireText(terms.subtitle, "Terms & Conditions subtitle", 240),
    notice: requireText(terms.notice, "Terms & Conditions notice", 2000),
    conditions: terms.conditions.map((condition, index) => {
      if (!condition || typeof condition !== "object") {
        const error = new Error(`Terms & Conditions item ${index + 1} is invalid.`);
        error.status = 400;
        error.code = "INVALID_STOREFRONT_CONTENT";
        throw error;
      }
      return {
        title: requireText(condition.title, `Terms & Conditions item ${index + 1} title`, 180, false),
        description: requireText(condition.description, `Terms & Conditions item ${index + 1} description`, 10000, false, true),
      };
    }),
  };
};

const normalizePrivacyPolicy = (policy) => {
  if (!policy || typeof policy !== "object") {
    const error = new Error("Privacy Policy content is required.");
    error.status = 400;
    error.code = "INVALID_STOREFRONT_CONTENT";
    throw error;
  }
  return {
    title: requireText(policy.title, "Privacy Policy title", 120, false),
    content: requireText(policy.content, "Privacy Policy content", 30000, false, true),
  };
};

const normalizeAboutPage = (aboutPage) => {
  const defaults = DEFAULT_STOREFRONT_CONTENT.aboutPage;
  if (!aboutPage || typeof aboutPage !== "object" || !Array.isArray(aboutPage.whyCards) || aboutPage.whyCards.length !== 3) {
    const error = new Error("About page content must include exactly three Why Choose Us cards.");
    error.status = 400;
    error.code = "INVALID_STOREFRONT_CONTENT";
    throw error;
  }

  const image = requireText(aboutPage.image ?? "", "About page image", 2048);
  if (image && !/^https:\/\//i.test(image)) {
    const error = new Error("About page image must use a secure URL.");
    error.status = 400;
    error.code = "INVALID_STOREFRONT_CONTENT";
    throw error;
  }

  return {
    image,
    title: requireText(aboutPage.title, "About page title", 100, false),
    description: requireText(aboutPage.description, "About page description", 10000, true, true),
    missionTitle: requireText(aboutPage.missionTitle, "Mission title", 100, false),
    missionDescription: requireText(aboutPage.missionDescription, "Mission description", 5000, true, true),
    whyTitle: requireText(aboutPage.whyTitle, "Why Choose Us title", 100, false),
    whyCards: aboutPage.whyCards.map((card, index) => {
      if (!card || typeof card !== "object") {
        const error = new Error(`Why Choose Us card ${index + 1} is invalid.`);
        error.status = 400;
        error.code = "INVALID_STOREFRONT_CONTENT";
        throw error;
      }
      return {
        title: requireText(card.title, `Why Choose Us card ${index + 1} title`, 100),
        description: requireText(card.description, `Why Choose Us card ${index + 1} description`, 2000, true, true),
      };
    }),
  };
};
