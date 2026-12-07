import assert from "node:assert/strict";
import test from "node:test";
import nepaliDateModule from "nepali-date-converter";
import { getManufacturerFinancialSummary } from "../controllers/financialController.js";
import {
  getConfiguredAdDateForNepaliDate,
  getConfiguredNepaliFiscalPeriod,
  getConfiguredNepaliFiscalYear,
  getConfiguredNepaliDateRange,
  getConfiguredNepaliMonthRange,
  getKathmanduDateRange,
  getNepaliCalendarDateFromAD,
  getNepaliDateRange,
  getNepaliFiscalPeriod,
  resolveCalendarDateInput,
  resolveCalendarDateFilterInput,
  resolveCalendarDateRangeInput,
  deleteNepaliCalendarYear,
  saveNepaliCalendarYear,
  validateNepaliCalendarYear,
} from "../services/nepaliFiscalCalendar.js";

const NepaliDate = nepaliDateModule.default || nepaliDateModule;

const kathmanduMidnightForBsDate = (year, monthIndex, day) => {
  const ad = new NepaliDate(year, monthIndex, day).getAD();
  return new Date(Date.UTC(ad.year, ad.month, ad.date) - 345 * 60_000);
};

test("BS Shrawan 1 begins the configured Nepali fiscal year at Kathmandu midnight", () => {
  const fiscalStart = kathmanduMidnightForBsDate(2083, 3, 1);
  const period = getNepaliFiscalPeriod(fiscalStart);
  assert.equal(period.fiscalYearName, "2083/2084");
  assert.equal(period.fiscalYearNumber, 2083);
  assert.equal(period.periodName, "2083-04");
  assert.equal(period.periodStart.getTime(), fiscalStart.getTime());
  assert.equal(period.timeZone, "Asia/Kathmandu");

  const priorInstant = new Date(fiscalStart.getTime() - 1);
  assert.equal(getNepaliFiscalPeriod(priorInstant).fiscalYearName, "2082/2083");
});

test("BS month periods meet exactly at Kathmandu midnight without gaps", () => {
  const shrawanStart = kathmanduMidnightForBsDate(2083, 3, 1);
  const nextMonthStart = kathmanduMidnightForBsDate(2083, 4, 1);
  const shrawan = getNepaliFiscalPeriod(shrawanStart);
  const bhadra = getNepaliFiscalPeriod(nextMonthStart);

  assert.equal(shrawan.periodName, "2083-04");
  assert.equal(shrawan.periodEnd.getTime() + 1, nextMonthStart.getTime());
  assert.equal(bhadra.periodName, "2083-05");
  assert.equal(bhadra.periodStart.getTime(), nextMonthStart.getTime());
});

test("Gregorian instants use the Asia/Kathmandu calendar date", () => {
  const nepaliDayStartUtc = new Date("2026-09-27T18:15:00.000Z");
  const expected = NepaliDate.fromAD(new Date(2026, 8, 28));
  const period = getNepaliFiscalPeriod(nepaliDayStartUtc);
  assert.equal(period.nepaliYear, expected.getYear());
  assert.equal(period.nepaliMonth, expected.getMonth() + 1);
});

test("BS date ranges map to inclusive Kathmandu calendar-day boundaries", () => {
  const range = getNepaliDateRange("2083-07-01", "2083-07-02");
  assert.equal(range.startDate.toISOString(), "2026-10-17T18:15:00.000Z");
  assert.equal(range.endDate.toISOString(), "2026-10-19T18:14:59.999Z");
});

test("Gregorian date ranges use half-open Kathmandu calendar-day boundaries", () => {
  const range = getKathmanduDateRange("2026-10-17", "2026-10-18");
  assert.equal(range.startDate.toISOString(), "2026-10-16T18:15:00.000Z");
  assert.equal(range.endDateExclusive.toISOString(), "2026-10-18T18:15:00.000Z");
  assert.throws(
    () => getKathmanduDateRange("2026-02-29", "2026-03-01"),
    { code: "INVALID_AD_DATE", statusCode: 400 },
  );
  assert.throws(
    () => getKathmanduDateRange("2026-10-18", "2026-10-17"),
    { code: "INVALID_AD_DATE_RANGE", statusCode: 400 },
  );
});

test("manufacturer summary rejects invalid custom dates as a client error before querying", async () => {
  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await getManufacturerFinancialSummary({
    query: { range: "custom", startDate: "2026-02-29", endDate: "2026-03-01" },
  }, response);
  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, "INVALID_AD_DATE");
});

test("BS date ranges reject invalid dates and reversed boundaries", () => {
  assert.throws(
    () => getNepaliDateRange("2083-07-40", "2083-08-01"),
    { code: "INVALID_NEPALI_DATE", statusCode: 400 },
  );
  assert.throws(
    () => getNepaliDateRange("2083-08-01", "2083-07-01"),
    { code: "INVALID_NEPALI_DATE_RANGE", statusCode: 400 },
  );
  assert.throws(
    () => getNepaliDateRange("2083-07-01", ""),
    { code: "NEPALI_DATE_RANGE_REQUIRED", statusCode: 400 },
  );
});

test("configured month lengths map BS days to matching Gregorian weekdays", async () => {
  const calendar = {
    year: 2080,
    adStartDate: "2023-04-15",
    monthDays: [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30],
    totalDays: 365,
  };
  const adStart = await getConfiguredAdDateForNepaliDate(2080, 1, 1, [calendar]);
  const bsStart = await getNepaliCalendarDateFromAD(new Date("2023-04-15T12:00:00Z"), [calendar]);
  assert.equal(bsStart, "2080-01-01");
  assert.equal(new Date(adStart.getTime() + 345 * 60_000).toISOString().slice(0, 10), "2023-04-15");
  assert.equal(
    new Date(adStart.getTime() + 345 * 60_000).getUTCDay(),
    new Date("2023-04-15T00:00:00Z").getUTCDay(),
  );

  const jesthaFirst = await getConfiguredAdDateForNepaliDate(2080, 2, 1, [calendar]);
  assert.equal(new Date(jesthaFirst.getTime() + 345 * 60_000).toISOString().slice(0, 10), "2023-05-16");
});

test("custom calendar ranges use entered month lengths and inclusive AD boundaries", async () => {
  const calendar = {
    year: 2080,
    adStartDate: "2023-04-15",
    monthDays: [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30],
    totalDays: 365,
  };
  const range = await getConfiguredNepaliDateRange("2080-01-01", "2080-01-31", [calendar]);
  assert.equal(range.startDate.toISOString(), "2023-04-14T18:15:00.000Z");
  assert.equal(range.endDate.toISOString(), "2023-05-15T18:14:59.999Z");
});

test("calendar date inputs preserve date-only BS semantics at Kathmandu boundaries", async () => {
  const calendar = {
    year: 2080,
    adStartDate: "2023-04-15",
    monthDays: [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30],
    totalDays: 365,
  };
  const date = await resolveCalendarDateInput("2080-01-01", "BS", [calendar]);
  assert.equal(date.toISOString(), "2023-04-14T18:15:00.000Z");
  assert.equal(await resolveCalendarDateInput("2023-04-15", "AD", [calendar]), "2023-04-15");

  const range = await resolveCalendarDateRangeInput("2080-01-01", "2080-01-31", "BS", [calendar]);
  assert.equal(range.startDate.toISOString(), "2023-04-14T18:15:00.000Z");
  assert.equal(range.endDate.toISOString(), "2023-05-15T18:14:59.999Z");
  const startFilter = await resolveCalendarDateFilterInput("2080-01-01", "", "BS", [calendar]);
  assert.equal(startFilter.startDate.toISOString(), "2023-04-14T18:15:00.000Z");
  assert.equal(startFilter.endDate, null);
  const endFilter = await resolveCalendarDateFilterInput("", "2080-01-01", "BS", [calendar]);
  assert.equal(endFilter.startDate, null);
  assert.equal(endFilter.endDate.toISOString(), "2023-04-15T18:14:59.999Z");
  await assert.rejects(resolveCalendarDateInput("2080-01-32", "BS", [calendar]), {
    code: "INVALID_NEPALI_DATE",
    statusCode: 400,
  });
  await assert.rejects(resolveCalendarDateInput("2080-01-01", "gregorian", [calendar]), {
    code: "INVALID_CALENDAR",
    statusCode: 400,
  });
});

test("AD calendar inputs validate dates and use inclusive Kathmandu day boundaries", async () => {
  await assert.rejects(resolveCalendarDateInput("2023-02-29", "AD"), {
    code: "INVALID_AD_DATE",
    statusCode: 400,
  });
  await assert.rejects(
    resolveCalendarDateRangeInput("2023-03-01", "2023-02-28", "AD"),
    { code: "INVALID_AD_DATE_RANGE", statusCode: 400 },
  );
  await assert.rejects(
    resolveCalendarDateFilterInput("2023-03-01", "2023-02-28", "AD"),
    { code: "INVALID_AD_DATE_RANGE", statusCode: 400 },
  );
  await assert.rejects(
    resolveCalendarDateFilterInput("2023-02-30", "", "AD"),
    { code: "INVALID_AD_DATE", statusCode: 400 },
  );

  const adRange = await resolveCalendarDateRangeInput("2023-04-15", "2023-04-16", "AD");
  assert.equal(adRange.startDate.toISOString(), "2023-04-14T18:15:00.000Z");
  assert.equal(adRange.endDate.toISOString(), "2023-04-16T18:14:59.999Z");
  const adFilter = await resolveCalendarDateFilterInput("2023-04-15", "2023-04-16", "AD");
  assert.equal(adFilter.startDate.toISOString(), "2023-04-14T18:15:00.000Z");
  assert.equal(adFilter.endDate.toISOString(), "2023-04-16T18:14:59.999Z");

  const timestampRange = await resolveCalendarDateRangeInput(
    "2023-04-15T00:00:00.000Z",
    "2023-04-15T12:00:00.000Z",
    "AD",
  );
  assert.equal(timestampRange.startDate.toISOString(), "2023-04-15T00:00:00.000Z");
  assert.equal(timestampRange.endDate.toISOString(), "2023-04-15T12:00:00.000Z");
});

test("custom calendar ranges require mappings for every BS year they cross", async () => {
  const calendar = {
    year: 2080,
    adStartDate: "2023-04-15",
    monthDays: [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30],
    totalDays: 365,
  };
  await assert.rejects(
    getConfiguredNepaliDateRange("2079-12-30", "2080-01-02", [calendar]),
    { code: "NEPALI_CALENDAR_YEAR_REQUIRED", statusCode: 409 },
  );
  await assert.rejects(
    getConfiguredNepaliDateRange("2080-12-30", "2081-01-02", [calendar]),
    { code: "NEPALI_CALENDAR_YEAR_REQUIRED", statusCode: 409 },
  );
});

test("configured calendar ranges reject reversed dates spanning multiple BS years", async () => {
  await assert.rejects(
    getConfiguredNepaliDateRange("2082-01-01", "2080-01-01", []),
    { code: "INVALID_NEPALI_DATE_RANGE", statusCode: 400 },
  );
});

test("custom calendar month periods follow configured month lengths", async () => {
  const calendar = {
    year: 2080,
    adStartDate: "2023-04-15",
    monthDays: [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30],
    totalDays: 365,
  };
  const nextCalendar = {
    year: 2081,
    adStartDate: "2024-04-14",
    monthDays: [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30],
    totalDays: 365,
  };
  const period = await getConfiguredNepaliFiscalPeriod(
    new Date("2023-07-18T12:00:00Z"),
    [nextCalendar, calendar],
  );
  assert.equal(period.periodName, "2080-04");
  assert.equal(period.periodStart.toISOString(), "2023-07-17T18:15:00.000Z");
  assert.equal(period.periodEnd.toISOString(), "2023-08-18T18:14:59.999Z");
  assert.equal(period.fiscalYearStart.toISOString(), period.periodStart.toISOString());
});

test("custom fiscal periods require both configured years in the fiscal cycle", async () => {
  const calendar = {
    year: 2080,
    adStartDate: "2023-04-15",
    monthDays: [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30],
    totalDays: 365,
  };
  await assert.rejects(
    getConfiguredNepaliFiscalPeriod(new Date("2023-07-18T12:00:00Z"), [calendar]),
    { code: "NEPALI_CALENDAR_YEAR_REQUIRED", statusCode: 409 },
  );
});

test("configured fiscal years generate twelve continuous Shrawan-to-Ashadh periods", async () => {
  const monthDays = [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30];
  const calendars = [
    { year: 2080, adStartDate: "2023-04-15", monthDays, totalDays: 365 },
    { year: 2081, adStartDate: "2024-04-14", monthDays, totalDays: 365 },
  ];

  const fiscalYear = await getConfiguredNepaliFiscalYear("2080-04-01", "2081-03-31", calendars);

  assert.equal(fiscalYear.periods.length, 12);
  assert.equal(fiscalYear.periods[0].periodName, "2080-04");
  assert.equal(fiscalYear.periods[11].periodName, "2081-03");
  assert.equal(fiscalYear.periods[0].startDate.toISOString(), fiscalYear.fiscalYearStart.toISOString());
  assert.equal(fiscalYear.periods[11].endDate.toISOString(), fiscalYear.fiscalYearEnd.toISOString());
  for (let index = 1; index < fiscalYear.periods.length; index += 1) {
    assert.equal(
      fiscalYear.periods[index].startDate.getTime(),
      fiscalYear.periods[index - 1].endDate.getTime() + 1,
    );
  }
});

test("fiscal-year generation rejects ranges not aligned to BS fiscal boundaries", async () => {
  await assert.rejects(
    getConfiguredNepaliFiscalYear("2080-01-01", "2081-12-30", []),
    { code: "INVALID_FISCAL_YEAR_RANGE", statusCode: 400 },
  );
});

test("configured BS month ranges map the first and last BS day to Kathmandu boundaries", async () => {
  const calendar = {
    year: 2080,
    adStartDate: "2023-04-15",
    monthDays: [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30],
    totalDays: 365,
  };
  const range = await getConfiguredNepaliMonthRange(2080, 2, [calendar]);
  assert.equal(range.startDate.toISOString(), "2023-05-15T18:15:00.000Z");
  assert.equal(range.endDate.toISOString(), "2023-06-16T18:14:59.999Z");
});

test("custom calendar definitions validate month counts, year length, and adjacent-year continuity", () => {
  const monthDays = [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30];
  assert.equal(
    validateNepaliCalendarYear({ year: 2080, adStartDate: "2023-04-15", monthDays }).totalDays,
    365,
  );
  assert.throws(
    () => validateNepaliCalendarYear({ year: 2080, adStartDate: "2023-04-15", monthDays: [31] }),
    { code: "INVALID_MONTH_DAYS", statusCode: 400 },
  );
  assert.throws(
    () => validateNepaliCalendarYear(
      { year: 2081, adStartDate: "2024-04-15", monthDays },
      [{ year: 2080, adStartDate: new Date("2023-04-15T00:00:00.000Z"), monthDays }],
    ),
    { code: "NEPALI_CALENDAR_GAP", statusCode: 409 },
  );
});

test("saved current-fiscal-year mappings can be updated and identical retries are idempotent", async () => {
  const years = new Map();
  const auditEvents = [];
  const tx = {
    nepaliCalendarYear: {
      findMany: async () => [...years.values()],
      create: async ({ data }) => {
        if (years.has(data.year)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        const saved = { ...data, id: `calendar-${data.year}` };
        years.set(data.year, saved);
        return saved;
      },
      update: async ({ where, data }) => {
        const saved = { ...years.get(where.year), ...data };
        years.set(where.year, saved);
        return saved;
      },
    },
  };
  const client = {
    $transaction: async (callback, options) => {
      assert.equal(options.isolationLevel, "Serializable");
      return callback(tx);
    },
  };
  const input = {
    year: 2080,
    adStartDate: "2023-04-15",
    monthDays: [31, 30, 31, 30, 31, 30, 31, 30, 31, 30, 30, 30],
  };
  const now = new Date("2023-08-01T12:00:00.000Z");
  const onSave = async (year, _tx, metadata) => auditEvents.push({ year, metadata });

  const saved = await saveNepaliCalendarYear(input, client, onSave, now);
  const retried = await saveNepaliCalendarYear(input, client, onSave, now);
  assert.equal(saved.adStartDate, input.adStartDate);
  assert.deepEqual(retried, saved);
  assert.equal(auditEvents.length, 1);
  const updated = await saveNepaliCalendarYear(
    { ...input, adStartDate: "2023-04-16" },
    client,
    onSave,
    now,
  );
  assert.equal(updated.adStartDate, "2023-04-16");
  assert.equal(auditEvents.length, 2);
  assert.equal(auditEvents[1].metadata.updated, true);
  assert.equal(auditEvents[1].metadata.beforeState.adStartDate, input.adStartDate);
});

test("past fiscal-year calendar mappings cannot be changed", async () => {
  const existing = {
    year: 2079,
    adStartDate: new Date("2022-04-15T00:00:00.000Z"),
    monthDays: [31, 30, 31, 30, 31, 30, 31, 30, 31, 30, 30, 30],
  };
  const tx = {
    nepaliCalendarYear: {
      findMany: async () => [existing],
      update: async () => {
        throw new Error("Past year must not be updated.");
      },
    },
  };
  const client = {
    $transaction: async (callback) => callback(tx),
  };

  await assert.rejects(
    saveNepaliCalendarYear({
      ...existing,
      adStartDate: "2022-04-16",
    }, client, null, new Date("2023-08-01T12:00:00.000Z")),
    { code: "NEPALI_CALENDAR_PAST_FISCAL_YEAR_LOCKED", statusCode: 409 },
  );
  assert.equal(existing.adStartDate.toISOString().slice(0, 10), "2022-04-15");
});

test("past fiscal-year mappings cannot be added", async () => {
  const followingYear = {
    year: 2079,
    adStartDate: new Date("2022-04-15T00:00:00.000Z"),
    monthDays: [31, 30, 31, 30, 31, 30, 31, 30, 31, 30, 30, 30],
  };
  const tx = {
    nepaliCalendarYear: {
      findMany: async () => [followingYear],
      create: async () => {
        throw new Error("Past year must not be created.");
      },
    },
  };
  const client = {
    $transaction: async (callback) => callback(tx),
  };

  await assert.rejects(
    saveNepaliCalendarYear({
      year: 2078,
      adStartDate: "2021-04-15",
      monthDays: followingYear.monthDays,
    }, client, null, new Date("2023-08-01T12:00:00.000Z")),
    { code: "NEPALI_CALENDAR_PAST_FISCAL_YEAR_LOCKED", statusCode: 409 },
  );
});

test("a BS year overlapping the current fiscal year remains editable before Shrawan", async () => {
  const existing = {
    year: 2079,
    adStartDate: new Date("2022-04-15T00:00:00.000Z"),
    monthDays: [31, 30, 31, 30, 31, 30, 31, 30, 31, 30, 30, 30],
  };
  let updatedRow = null;
  const tx = {
    nepaliCalendarYear: {
      findMany: async () => [existing],
      update: async ({ data }) => {
        updatedRow = { ...existing, ...data };
        return updatedRow;
      },
    },
  };
  const client = {
    $transaction: async (callback) => callback(tx),
  };

  const updated = await saveNepaliCalendarYear(
    {
      ...existing,
      adStartDate: "2022-04-15",
      monthDays: [30, 31, 31, 30, 31, 30, 31, 30, 31, 30, 30, 30],
    },
    client,
    null,
    new Date("2023-04-25T12:00:00.000Z"),
  );
  assert.equal(updated.year, 2079);
  assert.ok(updatedRow);
});

test("future fiscal-year calendar mappings can be updated", async () => {
  const existing = {
    year: 2081,
    adStartDate: new Date("2024-04-14T00:00:00.000Z"),
    monthDays: [31, 30, 31, 30, 31, 30, 31, 30, 31, 30, 30, 30],
  };
  const tx = {
    nepaliCalendarYear: {
      findMany: async () => [existing],
      update: async ({ data }) => ({ ...existing, ...data }),
    },
  };
  const client = {
    $transaction: async (callback) => callback(tx),
  };

  const updated = await saveNepaliCalendarYear(
    { ...existing, adStartDate: "2024-04-15" },
    client,
    null,
    new Date("2023-08-01T12:00:00.000Z"),
  );
  assert.equal(updated.adStartDate, "2024-04-15");
});

test("deleting a conflicting future calendar permits correcting and recreating an adjacent year", async () => {
  const days366 = [31, 30, 31, 30, 31, 30, 31, 30, 31, 30, 30, 31];
  const days365 = [31, 30, 31, 30, 31, 30, 31, 30, 31, 30, 30, 30];
  const years = new Map([
    [2083, { year: 2083, adStartDate: new Date("2026-11-14T00:00:00.000Z"), monthDays: days366 }],
    [2084, { year: 2084, adStartDate: new Date("2027-04-14T00:00:00.000Z"), monthDays: days365 }],
  ]);
  const auditEvents = [];
  const tx = {
    nepaliCalendarYear: {
      findMany: async () => [...years.values()],
      update: async ({ where, data }) => {
        const saved = { ...years.get(where.year), ...data };
        years.set(where.year, saved);
        return saved;
      },
      create: async ({ data }) => {
        const saved = { ...data, id: `calendar-${data.year}` };
        years.set(data.year, saved);
        return saved;
      },
      delete: async ({ where }) => {
        const deleted = years.get(where.year);
        years.delete(where.year);
        return deleted;
      },
    },
  };
  const client = {
    $transaction: async (callback, options) => {
      assert.equal(options.isolationLevel, "Serializable");
      return callback(tx);
    },
  };
  const now = new Date("2026-12-07T12:00:00.000Z");
  const correctedYear = { year: 2083, adStartDate: "2026-04-14", monthDays: days366 };

  await assert.rejects(
    saveNepaliCalendarYear(correctedYear, client, null, now),
    { code: "NEPALI_CALENDAR_OVERLAP", statusCode: 409 },
  );

  const deleted = await deleteNepaliCalendarYear(
    2084,
    client,
    async (calendar, _tx) => auditEvents.push({ action: "DELETED", calendar }),
    now,
  );
  assert.equal(deleted.year, 2084);
  assert.equal(auditEvents[0].action, "DELETED");
  assert.equal(years.has(2084), false);

  const corrected = await saveNepaliCalendarYear(correctedYear, client, null, now);
  assert.equal(corrected.adStartDate, "2026-04-14");
  const recreated = await saveNepaliCalendarYear(
    { year: 2084, adStartDate: "2027-04-15", monthDays: days365 },
    client,
    null,
    now,
  );
  assert.equal(recreated.adStartDate, "2027-04-15");
});

test("past fiscal-year calendar mappings cannot be deleted", async () => {
  const days365 = [31, 30, 31, 30, 31, 30, 31, 30, 31, 30, 30, 30];
  const years = new Map([
    [2082, { year: 2082, adStartDate: new Date("2025-04-14T00:00:00.000Z"), monthDays: days365 }],
    [2083, { year: 2083, adStartDate: new Date("2026-04-14T00:00:00.000Z"), monthDays: days365 }],
  ]);
  const tx = {
    nepaliCalendarYear: {
      findMany: async () => [...years.values()],
      delete: async ({ where }) => {
        years.delete(where.year);
        return { year: where.year };
      },
    },
  };
  const client = { $transaction: async (callback) => callback(tx) };

  await assert.rejects(
    deleteNepaliCalendarYear(2082, client, null, new Date("2026-12-07T12:00:00.000Z")),
    { code: "NEPALI_CALENDAR_PAST_FISCAL_YEAR_LOCKED", statusCode: 409 },
  );
  assert.equal(years.has(2082), true);
});

test("the current fiscal-year calendar mapping cannot be deleted", async () => {
  const days365 = [31, 30, 31, 30, 31, 30, 31, 30, 31, 30, 30, 30];
  const currentYear = {
    year: 2083,
    adStartDate: new Date("2026-04-14T00:00:00.000Z"),
    monthDays: days365,
  };
  let deleteCalled = false;
  const tx = {
    nepaliCalendarYear: {
      findMany: async () => [currentYear],
      delete: async () => {
        deleteCalled = true;
        return currentYear;
      },
    },
  };
  const client = { $transaction: async (callback) => callback(tx) };

  await assert.rejects(
    deleteNepaliCalendarYear(2083, client, null, new Date("2026-12-07T12:00:00.000Z")),
    { code: "NEPALI_CALENDAR_CURRENT_FISCAL_YEAR_DELETE_FORBIDDEN", statusCode: 409 },
  );
  assert.equal(deleteCalled, false);
});

test("deleting a missing calendar mapping returns a not-found error", async () => {
  const tx = {
    nepaliCalendarYear: {
      findMany: async () => [],
      delete: async () => {
        throw new Error("Missing calendar must not be deleted.");
      },
    },
  };
  const client = { $transaction: async (callback) => callback(tx) };

  await assert.rejects(
    deleteNepaliCalendarYear(2084, client, null, new Date("2026-12-07T12:00:00.000Z")),
    { code: "NEPALI_CALENDAR_YEAR_NOT_FOUND", statusCode: 404 },
  );
});