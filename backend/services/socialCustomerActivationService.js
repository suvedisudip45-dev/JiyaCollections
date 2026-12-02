import { prisma } from "../config/db.js";
import { assignAccountRole } from "./rbacService.js";

export const createSocialCustomerAuthAccount = async ({
  client = prisma,
  email,
  phone,
  passwordHash,
}) => {
  const account = await client.authAccount.create({
    data: {
      email,
      phone,
      passwordHash,
      role: "CUSTOMER",
      status: "ACTIVE",
      isEmailVerified: false,
      isPhoneVerified: false,
    },
  });

  await assignAccountRole(account.id, "CUSTOMER", { client });
  return account;
};
