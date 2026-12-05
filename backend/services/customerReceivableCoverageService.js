import { prisma } from "../config/db.js";
import {
  accountingDecimal,
  addDecimals,
  compareDecimals,
  subtractDecimals,
} from "./accountingDecimal.js";

const EXAMPLE_LIMIT = 50;
const zero = () => accountingDecimal("0");
const LEGACY_CUSTOMER_RECEIVABLE_WHERE = {
  category: "CUSTOMER_RECEIVABLE",
  status: { not: "CANCELLED" },
  OR: [
    { referenceType: { not: "MANUFACTURER_DIRECT" } },
    { referenceType: null },
  ],
};

const sum = (values) => values.reduce(
  (total, value) => addDecimals(total, value ?? "0"),
  zero(),
);

const movement = ({ debit = "0", credit = "0" } = {}) => subtractDecimals(debit, credit);

const appendExample = (examples, example) => {
  if (examples.length < EXAMPLE_LIMIT) examples.push(example);
};

const inspectCustomerDocuments = (documents, party) => {
  const exceptions = [];
  for (const document of documents) {
    const type = String(document.documentType || "").toUpperCase();
    if (!["INVOICE", "DEBIT_NOTE", "CREDIT_NOTE"].includes(type)) {
      exceptions.push({
        code: "UNSUPPORTED_CUSTOMER_DOCUMENT",
        documentId: document.id,
        message: `Customer receivable document type ${type || "(empty)"} is outside this coverage report.`,
      });
      continue;
    }

    const originalAmount = accountingDecimal(document.originalAmount, "Customer document original amount");
    const allocatedAmount = accountingDecimal(document.allocatedAmount, "Customer document allocated amount");
    const remainingAmount = accountingDecimal(document.remainingAmount, "Customer document remaining amount");
    const allocations = document.allocations || [];
    const allocationsById = new Map(allocations.map((allocation) => [allocation.id, allocation]));
    let netAllocations = zero();

    if (compareDecimals(originalAmount, "0") <= 0) {
      exceptions.push({
        code: "CUSTOMER_DOCUMENT_AMOUNT_INVALID",
        documentId: document.id,
        message: "Customer receivable document has a non-positive original amount.",
      });
    }
    for (const allocation of allocations) {
      const allocationType = String(allocation.allocationType || "").toUpperCase();
      const amount = accountingDecimal(allocation.amount, "Customer allocation amount");
      if (compareDecimals(amount, "0") <= 0) {
        exceptions.push({
          code: "CUSTOMER_ALLOCATION_AMOUNT_INVALID",
          documentId: document.id,
          allocationId: allocation.id,
          message: "Customer allocation has a non-positive amount.",
        });
      }
      if (!["CASH", "OFFSET", "REVERSAL"].includes(allocationType)) {
        exceptions.push({
          code: "UNCLASSIFIED_CUSTOMER_ALLOCATION",
          documentId: document.id,
          allocationId: allocation.id,
          message: "Customer allocation has no supported allocation type.",
        });
        continue;
      }
      const isReversal = allocationType === "REVERSAL";
      if (isReversal) {
        const originalAllocation = allocationsById.get(allocation.reversesAllocationId);
        if (
          !originalAllocation ||
          String(originalAllocation.allocationType || "").toUpperCase() === "REVERSAL" ||
          compareDecimals(originalAllocation.amount, amount) !== 0
        ) {
          exceptions.push({
            code: "CUSTOMER_ALLOCATION_REVERSAL_MISMATCH",
            documentId: document.id,
            allocationId: allocation.id,
            message: "Customer reversal allocation does not match an original allocation.",
          });
        }
      }
      netAllocations = isReversal
        ? subtractDecimals(netAllocations, amount)
        : addDecimals(netAllocations, amount);
    }

    if (
      compareDecimals(allocatedAmount, netAllocations) !== 0 ||
      compareDecimals(remainingAmount, subtractDecimals(originalAmount, allocatedAmount)) !== 0 ||
      compareDecimals(allocatedAmount, "0") < 0 ||
      compareDecimals(remainingAmount, "0") < 0
    ) {
      exceptions.push({
        code: "CUSTOMER_DOCUMENT_ALLOCATION_MISMATCH",
        documentId: document.id,
        message: "Customer document balance does not reconcile to its allocation history.",
      });
    }
  }
  return exceptions.map((exception) => ({
    ...exception,
    partyId: party.id,
    customerId: party.sourceEntityId,
  }));
};

export const buildCustomerReceivableCoverage = ({
  customerParties = [],
  customerDocuments = [],
  customerGlGroups = [],
  deliverySaleJournals = [],
  legacyReceivableAggregate = {},
  legacyReceivableSamples = [],
  receivableControlAccount = null,
} = {}) => {
  const partiesById = new Map(customerParties.map((party) => [party.id, party]));
  const partyIdByCustomerId = new Map(
    customerParties.map((party) => [party.sourceEntityId, party.id]),
  );
  const documentsByParty = new Map();
  const directOrderDocumentsBySource = new Map();
  const documentIntegrityExceptions = [];
  let documentIntegrityExceptionCount = 0;
  const addDocumentException = (exception) => {
    documentIntegrityExceptionCount += 1;
    appendExample(documentIntegrityExceptions, exception);
  };
  const supportedDocumentTypes = new Set(["INVOICE", "DEBIT_NOTE", "CREDIT_NOTE"]);

  for (const document of customerDocuments) {
    const party = document.party || partiesById.get(document.partyId);
    if (!party || party.partyType !== "CUSTOMER") {
      addDocumentException({
        code: "CUSTOMER_DOCUMENT_PARTY_MISMATCH",
        documentId: document.id,
        sourceId: document.sourceId,
        message: "Receivable document is not linked to a customer accounting party.",
      });
      continue;
    }

    if (document.sourceType === "DIRECT_ORDER_RECEIVABLE") {
      if (!document.sourceId) {
        addDocumentException({
          code: "DIRECT_ORDER_INVOICE_SOURCE_ID_MISSING",
          documentId: document.id,
          message: "A direct-order receivable invoice has no stable order source ID.",
        });
      }
      const sourceDocuments = directOrderDocumentsBySource.get(document.sourceId) || [];
      sourceDocuments.push({ ...document, party });
      directOrderDocumentsBySource.set(document.sourceId, sourceDocuments);
    }

    if (document.status !== "CANCELLED") {
      const partyDocuments = documentsByParty.get(document.partyId) || [];
      partyDocuments.push(document);
      documentsByParty.set(document.partyId, partyDocuments);
    }
  }

  for (const [partyId, documents] of documentsByParty) {
    const party = partiesById.get(partyId);
    if (!party) continue;
    for (const exception of inspectCustomerDocuments(documents, party)) {
      addDocumentException(exception);
    }
  }

  const sourceJournalGroups = new Map();
  const sourceDocumentExceptions = [];
  let sourceDocumentExceptionCount = 0;
  const addSourceException = (exception) => {
    sourceDocumentExceptionCount += 1;
    appendExample(sourceDocumentExceptions, exception);
  };
  for (const journal of deliverySaleJournals) {
    for (const line of journal.lines || []) {
      const linkedParty = line.accountingParty?.partyType === "CUSTOMER"
        ? line.accountingParty
        : null;
      const customerId = linkedParty?.sourceEntityId || String(line.customerId || "").trim();
      if (!customerId) continue;
      const partyId = linkedParty?.id || partyIdByCustomerId.get(customerId) || null;
      const key = `${journal.sourceId || ""}:${customerId}`;
      let group = sourceJournalGroups.get(key);
      if (!group) {
        group = {
          sourceId: journal.sourceId || "",
          customerId,
          partyId,
          journalIds: [],
          journalStatuses: [],
          sourceAmount: zero(),
        };
        sourceJournalGroups.set(key, group);
      }
      if (!group.journalIds.includes(journal.id)) {
        group.journalIds.push(journal.id);
        group.journalStatuses.push(journal.status);
      }
      group.sourceAmount = addDecimals(group.sourceAmount, movement(line));
      if (!line.accountingPartyId || !linkedParty) {
        addSourceException({
          code: "DELIVERY_SOURCE_PARTY_LINK_MISSING",
          sourceId: journal.sourceId,
          customerId,
          journalId: journal.id,
          message: "The delivery-sale receivable line relies on customerId rather than a linked customer accounting party.",
        });
      }
    }
  }

  const matchedDocumentIds = new Set();
  let matchedSourceCount = 0;
  for (const source of sourceJournalGroups.values()) {
    if (!source.sourceId) {
      addSourceException({
        code: "DELIVERY_SOURCE_ID_MISSING",
        customerId: source.customerId,
        message: "A customer delivery-sale receivable journal has no source order ID.",
      });
      continue;
    }

    const sourceDocuments = directOrderDocumentsBySource.get(source.sourceId) || [];
    const matchingDocuments = sourceDocuments.filter(
      (document) => document.party.sourceEntityId === source.customerId,
    );
    if (!matchingDocuments.length) {
      addSourceException({
        code: sourceDocuments.length ? "DELIVERY_SOURCE_PARTY_MISMATCH" : "DELIVERY_SOURCE_INVOICE_MISSING",
        sourceId: source.sourceId,
        customerId: source.customerId,
        journalIds: source.journalIds,
        message: sourceDocuments.length
          ? "The linked receivable invoice belongs to a different customer than the posted delivery-sale journal."
          : "A posted customer delivery-sale receivable has no linked direct-order invoice.",
      });
      continue;
    }

    if (matchingDocuments.length !== 1) {
      addSourceException({
        code: "DUPLICATE_DELIVERY_SOURCE_INVOICES",
        sourceId: source.sourceId,
        customerId: source.customerId,
        documentIds: matchingDocuments.map((document) => document.id),
        message: "More than one direct-order receivable invoice is linked to this customer order.",
      });
      continue;
    }

    const [document] = matchingDocuments;
    matchedDocumentIds.add(document.id);
    if (source.journalIds.length !== 1) {
      addSourceException({
        code: "DUPLICATE_DELIVERY_SOURCE_JOURNALS",
        sourceId: source.sourceId,
        customerId: source.customerId,
        journalIds: source.journalIds,
        message: "More than one delivery-sale journal contains this customer's receivable source.",
      });
      continue;
    }
    if (document.documentType !== "INVOICE") {
      addSourceException({
        code: "DELIVERY_SOURCE_DOCUMENT_TYPE_MISMATCH",
        sourceId: source.sourceId,
        customerId: source.customerId,
        documentId: document.id,
        message: "A direct-order receivable source is linked to a non-invoice document.",
      });
      continue;
    }
    if (compareDecimals(document.originalAmount, source.sourceAmount) !== 0) {
      addSourceException({
        code: "DELIVERY_SOURCE_INVOICE_AMOUNT_MISMATCH",
        sourceId: source.sourceId,
        customerId: source.customerId,
        documentId: document.id,
        journalAmount: source.sourceAmount.toFixed(2),
        invoiceAmount: accountingDecimal(document.originalAmount).toFixed(2),
        message: "The linked invoice face amount does not match the delivery-sale 1130 receivable posting.",
      });
      continue;
    }
    if (
      source.journalStatuses.includes("REVERSED") &&
      document.status !== "CANCELLED"
    ) {
      addSourceException({
        code: "REVERSED_DELIVERY_WITH_ACTIVE_INVOICE",
        sourceId: source.sourceId,
        customerId: source.customerId,
        documentId: document.id,
        message: "A reversed delivery-sale journal still has a non-cancelled customer invoice.",
      });
      continue;
    }
    matchedSourceCount += 1;
  }

  const sourceKeys = new Set(sourceJournalGroups.keys());
  for (const [sourceId, sourceDocuments] of directOrderDocumentsBySource) {
    for (const document of sourceDocuments) {
      if (document.status === "CANCELLED" || matchedDocumentIds.has(document.id)) continue;
      const matchingSource = sourceKeys.has(`${sourceId || ""}:${document.party.sourceEntityId}`);
      if (!matchingSource) {
        addSourceException({
          code: "DELIVERY_SOURCE_JOURNAL_MISSING",
          sourceId,
          customerId: document.party.sourceEntityId,
          documentId: document.id,
          message: "A non-cancelled direct-order receivable invoice has no matching customer delivery-sale journal.",
        });
      }
    }
  }

  const documentsByTypeAndParty = new Map();
  for (const [partyId, documents] of documentsByParty) {
    for (const document of documents) {
      const documentType = String(document.documentType || "").toUpperCase();
      if (!supportedDocumentTypes.has(documentType)) {
        continue;
      }
      const key = `${partyId}:${documentType}`;
      const group = documentsByTypeAndParty.get(key) || {
        partyId,
        documentType,
        balance: zero(),
        count: 0,
      };
      const sign = documentType === "CREDIT_NOTE" ? -1 : 1;
      group.balance = addDecimals(
        group.balance,
        sign < 0
          ? subtractDecimals("0", document.remainingAmount)
          : document.remainingAmount,
      );
      group.count += 1;
      documentsByTypeAndParty.set(key, group);
    }
  }

  const documentBalanceByParty = new Map();
  const documentCountByParty = new Map();
  for (const group of documentsByTypeAndParty.values()) {
    documentBalanceByParty.set(
      group.partyId,
      addDecimals(documentBalanceByParty.get(group.partyId) || "0", group.balance),
    );
    documentCountByParty.set(
      group.partyId,
      (documentCountByParty.get(group.partyId) || 0) + group.count,
    );
  }

  let customerPartyGlBalance = zero();
  for (const group of customerGlGroups) {
    const balance = movement({ debit: group._sum?.debit, credit: group._sum?.credit });
    if (partiesById.has(group.accountingPartyId)) {
      customerPartyGlBalance = addDecimals(customerPartyGlBalance, balance);
    }
  }
  const allPostedReceivableJournalBalance = sum(
    customerGlGroups.map((group) => movement({ debit: group._sum?.debit, credit: group._sum?.credit })),
  );
  const nonCustomerOrUnattributedGlBalance = subtractDecimals(
    allPostedReceivableJournalBalance,
    customerPartyGlBalance,
  );
  const customerDocumentOpenBalance = sum([...documentBalanceByParty.values()]);
  const partyIds = new Set([
    ...documentBalanceByParty.keys(),
    ...customerGlGroups
      .filter((group) => partiesById.has(group.accountingPartyId))
      .map((group) => group.accountingPartyId),
  ]);
  const partyBalanceExceptions = [];
  let partyVarianceCount = 0;
  let matchedPartyCount = 0;
  for (const partyId of partyIds) {
    const party = partiesById.get(partyId);
    if (!party) continue;
    const documentBalance = documentBalanceByParty.get(partyId) || zero();
    const glGroup = customerGlGroups.find((group) => group.accountingPartyId === partyId);
    const glBalance = movement({ debit: glGroup?._sum?.debit, credit: glGroup?._sum?.credit });
    const variance = subtractDecimals(glBalance, documentBalance);
    if (compareDecimals(variance, "0") === 0) {
      matchedPartyCount += 1;
    } else {
      partyVarianceCount += 1;
      appendExample(partyBalanceExceptions, {
        code: "CUSTOMER_PARTY_GL_DOCUMENT_VARIANCE",
        customerId: party.sourceEntityId,
        displayName: party.displayName,
        partyId,
        documentCount: documentCountByParty.get(partyId) || 0,
        documentBalance: documentBalance.toFixed(2),
        glBalance: glBalance.toFixed(2),
        variance: variance.toFixed(2),
        message: "Customer party-linked 1130 activity does not equal its open NPR receivable documents.",
      });
    }
  }

  const controlBalance = receivableControlAccount
    ? accountingDecimal(receivableControlAccount.currentBalance).toFixed(2)
    : null;
  const postedJournalBalance = allPostedReceivableJournalBalance.toFixed(2);
  const controlJournalVariance = receivableControlAccount
    ? subtractDecimals(controlBalance, postedJournalBalance).toFixed(2)
    : null;
  const legacyOpenBalance = accountingDecimal(
    legacyReceivableAggregate._sum?.remainingBalance ?? "0",
  ).toFixed(2);
  const legacyTotalAmount = accountingDecimal(
    legacyReceivableAggregate._sum?.totalAmount ?? "0",
  ).toFixed(2);
  const legacyReceivedAmount = accountingDecimal(
    legacyReceivableAggregate._sum?.receivedAmount ?? "0",
  ).toFixed(2);
  const sourceJournalCount = sourceJournalGroups.size;

  return {
    coverageStatus: "PARTIAL",
    isFullyReconciled: false,
    coverageBasis: "CUSTOMER_PARTY_NPR_DOCUMENTS_VS_TAGGED_1130_JOURNAL_LINES",
    summary: {
      customerPartyCount: partyIds.size,
      matchedPartyCount,
      partyVarianceCount,
      customerDocumentOpenBalance: customerDocumentOpenBalance.toFixed(2),
      customerPartyGlBalance: customerPartyGlBalance.toFixed(2),
      customerPartyGlVariance: subtractDecimals(
        customerPartyGlBalance,
        customerDocumentOpenBalance,
      ).toFixed(2),
      postedReceivableJournalBalance: postedJournalBalance,
      nonCustomerOrUnattributedGlBalance: nonCustomerOrUnattributedGlBalance.toFixed(2),
      receivableControlAccountBalance: controlBalance,
      controlToPostedJournalVariance: controlJournalVariance,
      postedDeliverySaleCustomerSourceCount: sourceJournalCount,
      matchedDeliverySaleInvoiceCount: matchedSourceCount,
      deliverySaleSourceExceptionCount: sourceDocumentExceptionCount,
      customerDocumentIntegrityExceptionCount: documentIntegrityExceptionCount,
      legacyCustomerReceivableCount: Number(legacyReceivableAggregate._count?._all || 0),
      legacyCustomerReceivableTotal: legacyTotalAmount,
      legacyCustomerReceivableReceived: legacyReceivedAmount,
      legacyCustomerReceivableOpen: legacyOpenBalance,
    },
    documentIntegrityExceptions,
    sourceDocumentExceptions,
    partyBalanceExceptions,
    legacyReceivables: {
      matchingStatus: "NOT_LINKED_TO_CUSTOMER_PARTIES",
      examples: legacyReceivableSamples.map((receivable) => ({
        id: receivable.id,
        referenceType: receivable.referenceType || null,
        referenceId: receivable.referenceType === "CUSTOMER_ORDER"
          ? receivable.referenceId || null
          : null,
        totalAmount: accountingDecimal(receivable.totalAmount).toFixed(2),
        receivedAmount: accountingDecimal(receivable.receivedAmount).toFixed(2),
        remainingBalance: accountingDecimal(receivable.remainingBalance).toFixed(2),
        status: receivable.status,
      })),
      examplesTruncated: Number(legacyReceivableAggregate._count?._all || 0) > legacyReceivableSamples.length,
    },
    limitations: [
      "This checks existing customer accounting-party documents against party-tagged posted 1130 journal lines; it does not prove every delivered order produced an accounting event or journal.",
      "Delivery source matching covers posted or reversed DELIVERY_SALE journals with customer 1130 lines and DIRECT_ORDER_RECEIVABLE invoices only.",
      "Legacy AccountReceivable balances are reported separately and are not matched to customers by payer name or inferred reference.",
      "Legacy receivables explicitly tagged MANUFACTURER_DIRECT are excluded from the customer-category legacy total.",
      "NCM/distributor COD, collaboration, non-NPR, customer refund payables, unmatched 1130 activity, and opening-balance evidence need separate coverage.",
      "This is internal ledger evidence only; no bank/provider statement is imported or independently verified.",
    ],
  };
};

export const getCustomerReceivableCoverage = async ({ client = prisma } = {}) => {
  const [
    customerParties,
    customerDocuments,
    customerGlGroups,
    deliverySaleJournals,
    legacyReceivableAggregate,
    legacyReceivableSamples,
    receivableControlAccount,
  ] = await Promise.all([
    client.accountingParty.findMany({
      where: { partyType: "CUSTOMER" },
      select: { id: true, sourceEntityId: true, displayName: true, partyType: true, status: true },
    }),
    client.accountingDocument.findMany({
      where: {
        side: "RECEIVABLE",
        currency: "NPR",
        party: { is: { partyType: "CUSTOMER" } },
      },
      select: {
        id: true,
        documentType: true,
        documentNumber: true,
        partyId: true,
        side: true,
        sourceType: true,
        sourceId: true,
        currency: true,
        originalAmount: true,
        allocatedAmount: true,
        remainingAmount: true,
        issueDate: true,
        status: true,
        allocations: {
          select: {
            id: true,
            allocationType: true,
            amount: true,
            cashTransactionId: true,
            journalEntryId: true,
            reversesAllocationId: true,
            allocatedAt: true,
          },
        },
        party: { select: { id: true, sourceEntityId: true, displayName: true, partyType: true, currency: true } },
      },
    }),
    client.journalLine.groupBy({
      by: ["accountingPartyId"],
      where: {
        account: { is: { accountCode: "1130" } },
        journalEntry: { is: { status: "POSTED" } },
      },
      _sum: { debit: true, credit: true },
    }),
    client.journalEntry.findMany({
      where: {
        sourceType: "DELIVERY_SALE",
        status: { in: ["POSTED", "REVERSED"] },
        lines: { some: { account: { is: { accountCode: "1130" } } } },
      },
      select: {
        id: true,
        sourceId: true,
        status: true,
        lines: {
          where: { account: { is: { accountCode: "1130" } } },
          select: {
            debit: true,
            credit: true,
            accountingPartyId: true,
            customerId: true,
            accountingParty: {
              select: { id: true, sourceEntityId: true, partyType: true },
            },
          },
        },
      },
    }),
    client.accountReceivable.aggregate({
      where: LEGACY_CUSTOMER_RECEIVABLE_WHERE,
      _count: { _all: true },
      _sum: { totalAmount: true, receivedAmount: true, remainingBalance: true },
    }),
    client.accountReceivable.findMany({
      where: LEGACY_CUSTOMER_RECEIVABLE_WHERE,
      select: {
        id: true,
        referenceType: true,
        referenceId: true,
        totalAmount: true,
        receivedAmount: true,
        remainingBalance: true,
        status: true,
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: EXAMPLE_LIMIT,
    }),
    client.account.findUnique({
      where: { accountCode: "1130" },
      select: { id: true, accountCode: true, currentBalance: true },
    }),
  ]);

  return buildCustomerReceivableCoverage({
    customerParties,
    customerDocuments,
    customerGlGroups,
    deliverySaleJournals,
    legacyReceivableAggregate,
    legacyReceivableSamples,
    receivableControlAccount,
  });
};
