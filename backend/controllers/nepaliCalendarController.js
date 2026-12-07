import { prisma } from "../config/db.js";
import { recordSystemAudit } from "../services/auditService.js";
import {
  deleteNepaliCalendarYear,
  getNepaliCalendarDateFromAD,
  getNepaliCalendarYears,
  saveNepaliCalendarYear,
} from "../services/nepaliFiscalCalendar.js";

export const listNepaliCalendarYears = async (req, res) => {
  try {
    const years = await getNepaliCalendarYears();
    const currentDate = await getNepaliCalendarDateFromAD(new Date(), years);
    return res.json({ success: true, years, currentDate });
  } catch (error) {
    console.error("List Nepali Calendar Years Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const deleteNepaliCalendarYearAdmin = async (req, res) => {
  try {
    const actorId = req.auth?.accountId || req.auth?.userId || null;
    const deletedYear = await deleteNepaliCalendarYear(
      req.params.year,
      prisma,
      (deleted, tx) => recordSystemAudit(
        { actorId, actorRole: "ADMIN", portalSource: "ADMIN" },
        {
          action: "NEPALI_CALENDAR_YEAR_DELETED",
          entityType: "NepaliCalendarYear",
          entityId: String(deleted.year),
          beforeState: deleted,
          afterState: { deleted: true },
        },
        { client: tx },
      ),
    );
    return res.json({ success: true, year: deletedYear });
  } catch (error) {
    console.error("Delete Nepali Calendar Year Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
      code: error.code,
    });
  }
};

export const saveNepaliCalendarYearAdmin = async (req, res) => {
  try {
    const year = Number(req.params.year || req.body?.year);
    if (req.params.year && year !== Number(req.body?.year)) {
      return res.status(400).json({
        success: false,
        message: "The BS year in the URL must match the submitted calendar year.",
        code: "CALENDAR_YEAR_MISMATCH",
      });
    }

    const actorId = req.auth?.accountId || req.auth?.userId || null;
    const savedYear = await saveNepaliCalendarYear(
      { ...req.body, year },
      prisma,
      (saved, tx, { updated, beforeState }) => recordSystemAudit(
        { actorId, actorRole: "ADMIN", portalSource: "ADMIN" },
        {
          action: updated ? "NEPALI_CALENDAR_YEAR_UPDATED" : "NEPALI_CALENDAR_YEAR_CREATED",
          entityType: "NepaliCalendarYear",
          entityId: String(saved.year),
          ...(updated ? { beforeState } : {}),
          afterState: {
            year: Number(saved.year),
            adStartDate: saved.adStartDate,
            monthDays: saved.monthDays,
          },
        },
        { client: tx },
      ),
    );
    return res.status(200).json({ success: true, year: savedYear });
  } catch (error) {
    console.error("Save Nepali Calendar Year Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
      code: error.code,
    });
  }
};
