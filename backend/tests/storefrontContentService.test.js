import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_HERO_CAROUSEL,
  DEFAULT_STOREFRONT_CONTENT,
  getStorefrontContent,
  getTermsAndConditionsVersion,
  recordCustomerTermsAcceptance,
  updateStorefrontContent,
} from "../services/storefrontContentService.js";

test("storefront content uses defaults when no configuration exists", async () => {
  const client = {
    storefrontContentConfig: {
      findUnique: async () => null,
    },
  };

  const content = await getStorefrontContent(client);
  const { termsVersion, ...settings } = content;
  assert.deepEqual(settings, DEFAULT_STOREFRONT_CONTENT);
  assert.equal(termsVersion, getTermsAndConditionsVersion(DEFAULT_STOREFRONT_CONTENT.termsAndConditions));
});

test("legacy default storefront names resolve to Pokhara Threads", async () => {
  const content = await getStorefrontContent({
    storefrontContentConfig: {
      findUnique: async () => ({ storeName: "Haven" }),
    },
  });

  assert.equal(content.storeName, "Pokhara Threads");
});

test("legacy placeholder contact details are not exposed as storefront contact information", async () => {
  const content = await getStorefrontContent({
    storefrontContentConfig: {
      findUnique: async () => ({
        contactPhone: "+1-8515-56789",
        contactEmail: "contact@aamacollections.com",
      }),
    },
  });

  assert.equal(content.contactPhone, "");
  assert.equal(content.contactEmail, "");
});

test("legacy announcement fields normalize to the multi-message list", async () => {
  const content = await getStorefrontContent({
    storefrontContentConfig: {
      findUnique: async () => ({
        announcementPrimary: "Free delivery",
        announcementSecondary: "New season arrivals",
      }),
    },
  });

  assert.deepEqual(content.announcements, ["Free delivery", "New season arrivals"]);
});

test("public storefront content returns the configured Privacy Policy without changing the terms version", async () => {
  const privacyPolicy = {
    title: "Customer Privacy",
    content: "Custom privacy content.\n\nContact us for requests.",
  };
  const termsAndConditions = DEFAULT_STOREFRONT_CONTENT.termsAndConditions;
  const content = await getStorefrontContent({
    storefrontContentConfig: {
      findUnique: async () => ({ privacyPolicy, termsAndConditions }),
    },
  });

  assert.deepEqual(content.privacyPolicy, privacyPolicy);
  assert.equal(content.termsVersion, getTermsAndConditionsVersion(termsAndConditions));
});

test("legacy announcement fields remain accepted when saving storefront content", async () => {
  const content = { ...DEFAULT_STOREFRONT_CONTENT };
  delete content.announcements;
  content.announcementPrimary = "Free delivery";
  content.announcementSecondary = "New season arrivals";
  const client = {
    storefrontContentConfig: {
      findUnique: async () => null,
      upsert: async ({ create }) => create,
    },
  };

  const saved = await updateStorefrontContent(content, client);

  assert.deepEqual(saved.announcements, ["Free delivery", "New season arrivals"]);
});

test("storefront content saves editable Privacy Policy text", async () => {
  const privacyPolicy = {
    title: "Updated Privacy Policy",
    content: "Updated section\n\nUpdated policy text.",
  };
  const client = {
    storefrontContentConfig: {
      findUnique: async () => ({
        storeName: "Pokhara Threads",
        privacyPolicy: DEFAULT_STOREFRONT_CONTENT.privacyPolicy,
      }),
      upsert: async ({ create }) => create,
    },
  };

  const saved = await updateStorefrontContent({
    ...DEFAULT_STOREFRONT_CONTENT,
    privacyPolicy,
  }, client);

  assert.deepEqual(saved.privacyPolicy, privacyPolicy);
});

test("storefront content rejects blank or oversized Privacy Policy text", async () => {
  const client = {
    storefrontContentConfig: {
      findUnique: async () => null,
    },
  };

  for (const content of ["   ", "x".repeat(30001)]) {
    await assert.rejects(
      updateStorefrontContent({
        ...DEFAULT_STOREFRONT_CONTENT,
        privacyPolicy: { ...DEFAULT_STOREFRONT_CONTENT.privacyPolicy, content },
      }, client),
      { code: "INVALID_STOREFRONT_CONTENT", status: 400 },
    );
  }
});

test("storefront content update saves announcements and benefit cards", async () => {
  const content = {
    ...DEFAULT_STOREFRONT_CONTENT,
    announcementPrimary: "Free delivery",
    announcements: [" Free delivery ", "", "New season arrivals"],
    logoImage: "https://res.cloudinary.com/store/logo.png",
    logoImageLight: "https://res.cloudinary.com/store/logo-light.png",
    logoImageDark: "https://res.cloudinary.com/store/logo-dark.png",
    footerDescription: "A shorter store description.",
    contactPhone: "+977 9800000000",
    contactEmail: "hello@example.com",
    aboutPage: {
      ...DEFAULT_STOREFRONT_CONTENT.aboutPage,
      description: " First paragraph.\n\nSecond paragraph. ",
      whyCards: DEFAULT_STOREFRONT_CONTENT.aboutPage.whyCards,
    },
    termsAndConditions: {
      ...DEFAULT_STOREFRONT_CONTENT.termsAndConditions,
      conditions: [
        { title: "First", description: "  First paragraph.\n\nSecond paragraph. " },
        { title: "Second", description: "Second condition." },
      ],
    },
    benefits: DEFAULT_STOREFRONT_CONTENT.benefits.map((benefit, index) => ({
      ...benefit,
      image: index === 0 ? "https://res.cloudinary.com/store/exchange.png" : "",
    })),
  };
  let saved;
  const client = {
    storefrontContentConfig: {
      findUnique: async () => ({ storeName: DEFAULT_STOREFRONT_CONTENT.storeName }),
      upsert: async (input) => {
        saved = input;
        return input.create;
      },
    },
  };

  const result = await updateStorefrontContent(content, client);

  assert.equal(result.announcementPrimary, "Free delivery");
  assert.equal(result.announcementSecondary, "New season arrivals");
  assert.deepEqual(result.announcements, ["Free delivery", "New season arrivals"]);
  assert.equal(result.logoImage, "https://res.cloudinary.com/store/logo.png");
  assert.equal(result.logoImageLight, "https://res.cloudinary.com/store/logo-light.png");
  assert.equal(result.logoImageDark, "https://res.cloudinary.com/store/logo-dark.png");
  assert.equal(result.footerDescription, "A shorter store description.");
  assert.equal(result.contactPhone, "+977 9800000000");
  assert.equal(result.contactEmail, "hello@example.com");
  assert.deepEqual(result.heroCarousel, content.heroCarousel);
  assert.equal(result.aboutPage.description, content.aboutPage.description);
  assert.deepEqual(result.termsAndConditions.conditions, content.termsAndConditions.conditions);
  assert.deepEqual(saved.update.termsAndConditions.conditions, content.termsAndConditions.conditions);
  assert.equal(result.benefits[0].image, content.benefits[0].image);
  assert.deepEqual(saved.update.benefits, content.benefits);
  assert.deepEqual(saved.update.announcements, ["Free delivery", "New season arrivals"]);
  assert.deepEqual(saved.update.heroCarousel, content.heroCarousel);
});

test("storefront announcements accept an empty list and reject messages longer than 180 characters", async () => {
  const client = {
    storefrontContentConfig: {
      findUnique: async () => null,
      upsert: async ({ create }) => create,
    },
  };

  const emptyList = await updateStorefrontContent({
    ...DEFAULT_STOREFRONT_CONTENT,
    announcements: [],
  }, client);
  assert.deepEqual(emptyList.announcements, []);
  assert.equal(emptyList.announcementPrimary, "");
  assert.equal(emptyList.announcementSecondary, "");

  await assert.rejects(
    updateStorefrontContent({
      ...DEFAULT_STOREFRONT_CONTENT,
      announcements: ["x".repeat(181)],
    }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 },
  );
});

test("storefront name changes are saved and reflected in existing Terms & Conditions branding", async () => {
  const legacyTerms = {
    ...DEFAULT_STOREFRONT_CONTENT.termsAndConditions,
    subtitle: "Aashrit Corner — Customer Agreement & Policies",
    notice: "By shopping at Aashrit Corner, you agree to these policies.",
  };
  let saved;
  const client = {
    storefrontContentConfig: {
      findUnique: async () => ({ storeName: "Aashrit Corner" }),
      upsert: async ({ update }) => {
        saved = update;
        return update;
      },
    },
  };

  const result = await updateStorefrontContent({
    ...DEFAULT_STOREFRONT_CONTENT,
    storeName: "Jiya Collections",
    termsAndConditions: legacyTerms,
  }, client);

  assert.equal(result.storeName, "Jiya Collections");
  assert.equal(saved.storeName, "Jiya Collections");
  assert.equal(result.termsAndConditions.subtitle, "Jiya Collections — Customer Agreement & Policies");
  assert.equal(result.termsAndConditions.notice, "By shopping at Jiya Collections, you agree to these policies.");
});

test("storefront content requires a nonblank store name within the configured limit", async () => {
  const client = {
    storefrontContentConfig: {
      findUnique: async () => null,
      upsert: async ({ create }) => create,
    },
  };

  await assert.rejects(
    updateStorefrontContent({ ...DEFAULT_STOREFRONT_CONTENT, storeName: "   " }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 },
  );
  await assert.rejects(
    updateStorefrontContent({ ...DEFAULT_STOREFRONT_CONTENT, storeName: "x".repeat(121) }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 },
  );
});

test("storefront content accepts blank optional promotional and About copy", async () => {
  const client = {
    storefrontContentConfig: {
      findUnique: async () => null,
      upsert: async ({ create }) => create,
    },
  };

  const content = await updateStorefrontContent(DEFAULT_STOREFRONT_CONTENT, client);

  assert.equal(content.footerDescription, "");
  assert.equal(content.contactPhone, "");
  assert.equal(content.contactEmail, "");
  assert.equal(content.aboutPage.description, "");
  assert.equal(content.aboutPage.missionDescription, "");
  assert.ok(content.aboutPage.whyCards.every((card) => card.description === ""));
  assert.ok(content.benefits.every((benefit) => !benefit.title && !benefit.description));
});

test("storefront light and dark logos must be HTTPS URLs or blank", async () => {
  const client = {
    storefrontContentConfig: {
      findUnique: async () => null,
      upsert: async ({ create }) => create,
    },
  };
  assert.equal(
    (await updateStorefrontContent({ ...DEFAULT_STOREFRONT_CONTENT, logoImage: "" }, client)).logoImage,
    "",
  );
  await assert.rejects(
    updateStorefrontContent({ ...DEFAULT_STOREFRONT_CONTENT, logoImage: "http://example.com/logo.png" }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 },
  );
  await assert.rejects(
    updateStorefrontContent({
      ...DEFAULT_STOREFRONT_CONTENT,
      logoImageLight: "http://example.com/light-logo.png",
    }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 },
  );
  await assert.rejects(
    updateStorefrontContent({
      ...DEFAULT_STOREFRONT_CONTENT,
      logoImageDark: "http://example.com/dark-logo.png",
    }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 },
  );
});

test("storefront terms allow an empty list but reject more than 50 conditions", async () => {
  const client = {
    storefrontContentConfig: {
      findUnique: async () => null,
      upsert: async (input) => input.create,
    },
  };
  const noConditions = {
    ...DEFAULT_STOREFRONT_CONTENT,
    termsAndConditions: { ...DEFAULT_STOREFRONT_CONTENT.termsAndConditions, conditions: [] },
  };
  assert.deepEqual((await updateStorefrontContent(noConditions, client)).termsAndConditions.conditions, []);
  await assert.rejects(
    updateStorefrontContent({
      ...DEFAULT_STOREFRONT_CONTENT,
      termsAndConditions: {
        ...DEFAULT_STOREFRONT_CONTENT.termsAndConditions,
        conditions: Array.from({ length: 51 }, () => ({ title: "Condition", description: "Details" })),
      },
    }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 }
  );
});

test("terms acceptance stores the authoritative snapshot, version, timestamp context, and source", async () => {
  const version = getTermsAndConditionsVersion(DEFAULT_STOREFRONT_CONTENT.termsAndConditions);
  let created;
  const client = {
    storefrontContentConfig: { findUnique: async () => null },
    customerTermsAcceptance: {
      create: async ({ data }) => {
        created = data;
        return { id: "acceptance-id", ...data, acceptedAt: new Date("2026-11-01T00:00:00.000Z") };
      },
    },
  };

  const acceptance = await recordCustomerTermsAcceptance({
    client,
    customerId: "customer-id",
    accepted: true,
    termsVersion: version,
    ipAddress: "127.0.0.1",
    userAgent: "test-browser",
    source: "SELF_SERVICE",
  });

  assert.equal(acceptance.acceptedAt.toISOString(), "2026-11-01T00:00:00.000Z");
  assert.equal(created.customerId, "customer-id");
  assert.equal(created.termsVersion, version);
  assert.deepEqual(created.termsSnapshot, DEFAULT_STOREFRONT_CONTENT.termsAndConditions);
  assert.equal(created.ipAddress, "127.0.0.1");
  assert.equal(created.userAgent, "test-browser");
  assert.equal(created.source, "SELF_SERVICE");
});

test("terms acceptance version and saved snapshot use the configured storefront name", async () => {
  const config = {
    storeName: "Jiya Collections",
    termsAndConditions: {
      ...DEFAULT_STOREFRONT_CONTENT.termsAndConditions,
      subtitle: "Aashrit Corner — Customer Agreement & Policies",
      notice: "By shopping at Aashrit Corner, you agree to these policies.",
    },
  };
  let created;
  const client = {
    storefrontContentConfig: { findUnique: async () => config },
    customerTermsAcceptance: {
      create: async ({ data }) => {
        created = data;
        return data;
      },
    },
  };
  const storefrontContent = await getStorefrontContent(client);
  const acceptance = await recordCustomerTermsAcceptance({
    client,
    customerId: "customer-id",
    accepted: true,
    termsVersion: storefrontContent.termsVersion,
    source: "SELF_SERVICE",
  });

  assert.equal(acceptance.termsVersion, storefrontContent.termsVersion);
  assert.equal(created.termsSnapshot.subtitle, "Jiya Collections — Customer Agreement & Policies");
  assert.equal(created.termsSnapshot.notice, "By shopping at Jiya Collections, you agree to these policies.");
});

test("terms acceptance rejects unchecked and stale terms", async () => {
  const client = {
    storefrontContentConfig: { findUnique: async () => null },
    customerTermsAcceptance: { create: async () => assert.fail("Invalid acceptance must not be recorded.") },
  };
  await assert.rejects(recordCustomerTermsAcceptance({
    client,
    customerId: "customer-id",
    accepted: false,
    termsVersion: getTermsAndConditionsVersion(DEFAULT_STOREFRONT_CONTENT.termsAndConditions),
    source: "SELF_SERVICE",
  }), { code: "TERMS_ACCEPTANCE_REQUIRED", status: 400 });
  await assert.rejects(recordCustomerTermsAcceptance({
    client,
    customerId: "customer-id",
    accepted: true,
    termsVersion: "0".repeat(64),
    source: "SELF_SERVICE",
  }), { code: "TERMS_VERSION_CHANGED", status: 409 });
});

test("storefront content requires exactly three benefits and secure image URLs", async () => {
  const client = {
    storefrontContentConfig: { findUnique: async () => null },
  };
  await assert.rejects(
    updateStorefrontContent({ ...DEFAULT_STOREFRONT_CONTENT, benefits: [] }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 }
  );
  await assert.rejects(
    updateStorefrontContent({
      ...DEFAULT_STOREFRONT_CONTENT,
      benefits: DEFAULT_STOREFRONT_CONTENT.benefits.map((benefit, index) => (
        index === 0 ? { ...benefit, image: "http://example.com/image.png" } : benefit
      )),
    }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 }
  );
});

test("homepage carousel keeps four fixed portals and saves only explicitly added Explore Shop slides", async () => {
  const client = {
    storefrontContentConfig: {
      findUnique: async () => null,
      upsert: async ({ create }) => create,
    },
  };
  const heroCarousel = [
    ...DEFAULT_HERO_CAROUSEL.map((slide, index) => (
      index === 0
        ? {
          ...slide,
          title: "The modern wardrobe",
          image: "https://res.cloudinary.com/store/men.jpg",
          mobileImage: "https://res.cloudinary.com/store/men-mobile.jpg",
        }
        : slide
    )),
    {
      id: "explore-1",
      custom: true,
      title: "Explore the edit",
      description: "A few considered favorites for every day.",
      image: "https://res.cloudinary.com/store/explore.jpg",
      mobileImage: "https://res.cloudinary.com/store/explore-mobile.jpg",
    },
  ];
  const content = await updateStorefrontContent({
    ...DEFAULT_STOREFRONT_CONTENT,
    heroCarousel,
  }, client);

  assert.equal(content.heroCarousel.length, 5);
  assert.equal(content.heroCarousel[0].title, "The modern wardrobe");
  assert.equal(content.heroCarousel[0].image, "https://res.cloudinary.com/store/men.jpg");
  assert.equal(content.heroCarousel[0].mobileImage, "https://res.cloudinary.com/store/men-mobile.jpg");
  assert.deepEqual(
    content.heroCarousel.slice(0, 4).map((slide) => slide.id),
    DEFAULT_HERO_CAROUSEL.map((slide) => slide.id),
  );
  assert.equal(content.heroCarousel[4].id, "explore-1");
  assert.equal(content.heroCarousel[4].mobileImage, "https://res.cloudinary.com/store/explore-mobile.jpg");
  assert.equal("price" in content.heroCarousel[2], false);
  assert.equal("discount" in content.heroCarousel[3], false);
  assert.equal(content.heroCarousel[4].custom, true);

  await assert.rejects(
    updateStorefrontContent({
      ...DEFAULT_STOREFRONT_CONTENT,
      heroCarousel: DEFAULT_HERO_CAROUSEL.slice(0, 3),
    }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 },
  );
  await assert.rejects(
    updateStorefrontContent({
      ...DEFAULT_STOREFRONT_CONTENT,
      heroCarousel: DEFAULT_HERO_CAROUSEL.map((slide, index) => (
        index === 0 ? { ...slide, mobileImage: "http://example.com/men-mobile.jpg" } : slide
      )),
    }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 },
  );
  await assert.rejects(
    updateStorefrontContent({
      ...DEFAULT_STOREFRONT_CONTENT,
      heroCarousel: heroCarousel.map((slide, index) => (
        index === 0 ? { ...slide, image: "http://example.com/men.jpg" } : slide
      )),
    }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 },
  );
  await assert.rejects(
    updateStorefrontContent({
      ...DEFAULT_STOREFRONT_CONTENT,
      heroCarousel: [
        ...DEFAULT_HERO_CAROUSEL,
        ...Array.from({ length: 5 }, (_, index) => ({
          id: `explore-${index + 1}`,
          custom: true,
          title: `Explore ${index + 1}`,
          description: "",
          image: "",
        })),
      ],
    }, client),
    { code: "INVALID_STOREFRONT_CONTENT", status: 400 },
  );
});

test("legacy carousel rows are hidden unless Explore Shop content was customized", async () => {
  const legacyFixedSlides = DEFAULT_HERO_CAROUSEL.map(({ id, title, description, image }) => ({
    id,
    title,
    description,
    image,
  }));
  const legacyFixedContent = await getStorefrontContent({
    storefrontContentConfig: {
      findUnique: async () => ({ heroCarousel: legacyFixedSlides }),
    },
  });
  assert.deepEqual(
    legacyFixedContent.heroCarousel.map((slide) => slide.mobileImage),
    ["", "", "", ""],
  );

  const legacySlides = [
    { id: "explore-1", title: "Quiet Confidence", description: "Timeless silhouettes that go further, without the fuss.", image: "" },
    { id: "explore-2", title: "Everyday, Elevated", description: "Easy-to-wear pieces with a polished finish.", image: "" },
    { id: "explore-3", title: "Find Your Own Fit", description: "Fresh proportions and thoughtful details, made to move with you.", image: "" },
    { id: "explore-4", title: "The Considered Wardrobe", description: "Build a wardrobe you love, one good piece at a time.", image: "" },
  ];
  const content = await getStorefrontContent({
    storefrontContentConfig: {
      findUnique: async () => ({
        heroCarousel: [...DEFAULT_HERO_CAROUSEL, ...legacySlides],
      }),
    },
  });

  assert.deepEqual(content.heroCarousel.map((slide) => slide.id), DEFAULT_HERO_CAROUSEL.map((slide) => slide.id));

  const customizedContent = await getStorefrontContent({
    storefrontContentConfig: {
      findUnique: async () => ({
        heroCarousel: [
          ...DEFAULT_HERO_CAROUSEL,
          ...legacySlides.map((slide, index) => (
            index === 1 ? { ...slide, description: "A newly curated edit." } : slide
          )),
        ],
      }),
    },
  });
  assert.equal(customizedContent.heroCarousel.length, 5);
  assert.equal(customizedContent.heroCarousel[4].id, "explore-1");
  assert.equal(customizedContent.heroCarousel[4].custom, true);

  const mobileImageOnly = await getStorefrontContent({
    storefrontContentConfig: {
      findUnique: async () => ({
        heroCarousel: [
          ...DEFAULT_HERO_CAROUSEL,
          ...legacySlides.map((slide, index) => (
            index === 0
              ? { ...slide, mobileImage: "https://res.cloudinary.com/store/mobile-only.jpg" }
              : slide
          )),
        ],
      }),
    },
  });
  assert.equal(mobileImageOnly.heroCarousel.length, 5);
  assert.equal(
    mobileImageOnly.heroCarousel[4].mobileImage,
    "https://res.cloudinary.com/store/mobile-only.jpg",
  );
});
