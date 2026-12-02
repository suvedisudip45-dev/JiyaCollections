import { prisma } from "../config/db.js";

export const isEmailUsedAcrossPortals = async (email, client = prisma) => {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const emailLookup = { where: { email: normalizedEmail }, select: { id: true } };
  const matches = await Promise.all([
    client.authAccount.findUnique(emailLookup),
    client.user.findUnique(emailLookup),
    client.admin.findUnique(emailLookup),
    client.manufacturer.findUnique(emailLookup),
    client.marketingPartner.findUnique(emailLookup),
  ]);

  return matches.some(Boolean);
};
