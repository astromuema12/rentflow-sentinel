import { NextResponse } from "next/server";
import { getPrisma } from "@/lib/prisma";
import {
  authorizationErrorResponse,
  requireOrganizationAccess,
} from "@/lib/auth/authorization";
import { MembershipRole } from "@prisma/client";
import { createHash } from "crypto";
import { isSameOriginRequest } from "@/lib/http";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_DATA_ROWS = 20_000;

/**
 * Minimal RFC 4180 style parser: supports quoted fields, escaped quotes, CRLF,
 * and newlines inside quoted fields. Returns raw cell arrays (header included).
 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let index = text.charCodeAt(0) === 0xfeff ? 1 : 0; // strip BOM

  for (; index < text.length; index += 1) {
    const char = text[index];

    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (char === "\r") {
      // handled as part of CRLF; ignore lone carriage returns
    } else {
      field += char;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
}

const HEADER_ALIASES = {
  amount: ["amount", "transaction amount", "value"],
  date: ["date", "transaction date", "value date", "valuedate"],
  description: ["description", "details", "narration"],
  reference: ["reference", "ref", "transaction reference"],
  payerPayee: [
    "payer/payee",
    "payerpayee",
    "payee",
    "payer",
    "beneficiary",
    "counterparty",
  ],
  currency: ["currency", "ccy"],
  type: ["type", "transaction type", "transaction_type", "dr/cr"],
} as const;

function normalizeHeader(value: string): string {
  return value.trim().toLowerCase();
}

function readField(
  row: Record<string, string>,
  aliases: readonly string[],
): string | undefined {
  for (const alias of aliases) {
    const value = row[alias];
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return undefined;
}

/** Returns the signed amount or null when the value is not a number. */
function parseAmount(value: string | undefined): number | null {
  if (!value) return null;
  const isNegative = /^\(.*\)$/.test(value.trim());
  const cleaned = value.replace(/[^\d.-]/g, "");
  if (!cleaned || cleaned === "-" || cleaned === ".") return null;
  const amount = Number(cleaned);
  if (!Number.isFinite(amount)) return null;
  return isNegative ? -Math.abs(amount) : amount;
}

/** Parses ISO and common Kenyan DD/MM/YYYY dates. Returns null when invalid. */
function parseDate(value: string | undefined): Date | null {
  if (!value) return null;
  const trimmed = value.trim();

  const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(trimmed);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    ) {
      return date;
    }
    // Not a valid DD/MM/YYYY; fall through to the native parser so formats like
    // MM/DD/YYYY still work.
  }

  const date = new Date(trimmed);
  return Number.isNaN(date.getTime()) ? null : date;
}

function resolveType(
  explicit: string | undefined,
  signedAmount: number,
): "DEBIT" | "CREDIT" {
  const value = explicit?.trim().toUpperCase();
  if (["DEBIT", "DR", "D", "WITHDRAWAL"].includes(value ?? "")) return "DEBIT";
  if (["CREDIT", "CR", "C", "DEPOSIT"].includes(value ?? "")) return "CREDIT";
  // Fall back to the amount sign rather than silently treating everything as a credit.
  return signedAmount < 0 ? "DEBIT" : "CREDIT";
}

type ParsedRow = {
  rowNumber: number;
  rowHash: string;
  rawData: Record<string, string>;
  signedAmount: number;
  transactionDate: Date;
  description: string | null;
  reference: string | null;
  payerPayee: string | null;
  currency: string;
  type: "DEBIT" | "CREDIT";
};

export async function POST(
  request: Request,
  { params }: { params: Promise<{ organizationId: string }> },
) {
  try {
    if (!isSameOriginRequest(request)) {
      return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
    }

    const { organizationId } = await params;
    const access = await requireOrganizationAccess(
      organizationId,
      MembershipRole.OPERATOR,
    );

    const declaredLength = Number(request.headers.get("content-length") ?? "0");
    if (declaredLength > MAX_UPLOAD_BYTES + 1024 * 1024) {
      return NextResponse.json(
        { error: "The uploaded file is too large (maximum 10 MB)." },
        { status: 413 },
      );
    }

    const formData = await request.formData();
    const file = formData.get("file");

    if (!file || typeof file === "string") {
      return NextResponse.json({ error: "No file uploaded" }, { status: 400 });
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      return NextResponse.json(
        { error: "The uploaded file is too large (maximum 10 MB)." },
        { status: 413 },
      );
    }
    if (!/\.csv$/i.test(file.name)) {
      return NextResponse.json(
        { error: "Upload a .csv file." },
        { status: 400 },
      );
    }

    const text = await file.text();
    const rows = parseCsv(text);
    if (rows.length < 2) {
      return NextResponse.json(
        { error: "No data rows found" },
        { status: 400 },
      );
    }

    const headers = rows[0].map((header) => header.trim());
    const dataRows = rows
      .slice(1)
      .filter((cells) => cells.some((cell) => cell.trim() !== ""));

    if (dataRows.length === 0) {
      return NextResponse.json(
        { error: "No data rows found" },
        { status: 400 },
      );
    }
    if (dataRows.length > MAX_DATA_ROWS) {
      return NextResponse.json(
        {
          error: `The file contains too many rows (maximum ${MAX_DATA_ROWS.toLocaleString()}). Split it into smaller imports.`,
        },
        { status: 413 },
      );
    }

    const parsedRows: ParsedRow[] = [];
    const errors: Array<{ row: number; message: string }> = [];
    const seenHashes = new Set<string>();
    let duplicatesSkipped = 0;

    for (let index = 0; index < dataRows.length; index += 1) {
      const cells = dataRows[index];
      const rowNumber = index + 2; // +1 for header, +1 for 1-based numbering

      if (cells.length !== headers.length) {
        errors.push({
          row: rowNumber,
          message: `Expected ${headers.length} columns but found ${cells.length}.`,
        });
        continue;
      }

      const rawData: Record<string, string> = {};
      // Keep the original header casing for display, but look values up
      // case-insensitively so banks can vary their column names.
      const lookup: Record<string, string> = {};
      headers.forEach((header, column) => {
        if (!header) return;
        const value = cells[column] ?? "";
        rawData[header] = value;
        lookup[normalizeHeader(header)] = value;
      });

      const signedAmount = parseAmount(
        readField(lookup, HEADER_ALIASES.amount),
      );
      if (signedAmount === null) {
        errors.push({
          row: rowNumber,
          message: "Amount is missing or invalid.",
        });
        continue;
      }

      const transactionDate = parseDate(readField(lookup, HEADER_ALIASES.date));
      if (!transactionDate) {
        errors.push({ row: rowNumber, message: "Date is missing or invalid." });
        continue;
      }

      const rowHash = createHash("sha256")
        .update(JSON.stringify(rawData))
        .digest("hex");
      if (seenHashes.has(rowHash)) {
        duplicatesSkipped += 1;
        continue;
      }
      seenHashes.add(rowHash);

      parsedRows.push({
        rowNumber,
        rowHash,
        rawData,
        signedAmount,
        transactionDate,
        description: readField(lookup, HEADER_ALIASES.description) ?? null,
        reference: readField(lookup, HEADER_ALIASES.reference) ?? null,
        payerPayee: readField(lookup, HEADER_ALIASES.payerPayee) ?? null,
        currency:
          readField(lookup, HEADER_ALIASES.currency)?.toUpperCase() ?? "KES",
        type: resolveType(readField(lookup, HEADER_ALIASES.type), signedAmount),
      });
    }

    if (errors.length > 0) {
      return NextResponse.json(
        {
          error: `Fix ${errors.length} invalid row${errors.length === 1 ? "" : "s"} and re-upload.`,
          errors: errors.slice(0, 20),
        },
        { status: 400 },
      );
    }
    if (parsedRows.length === 0) {
      return NextResponse.json(
        { error: "No valid data rows found" },
        { status: 400 },
      );
    }

    const prisma = getPrisma();
    const checksum = createHash("sha256").update(text).digest("hex");

    const existingBatch = await prisma.importBatch.findFirst({
      where: {
        organizationId,
        checksum,
        status: { in: ["PROCESSING", "COMPLETED", "PARTIALLY_COMPLETED"] },
      },
      select: { id: true },
    });
    if (existingBatch) {
      return NextResponse.json(
        {
          error: "This file has already been imported.",
          batchId: existingBatch.id,
        },
        { status: 409 },
      );
    }

    // One transaction: either the whole file is imported or nothing is.
    const batch = await prisma.$transaction(async (transaction) => {
      const created = await transaction.importBatch.create({
        data: {
          organizationId,
          uploadedById: access.id,
          filename: file.name,
          sourceType: "CSV",
          status: "PROCESSING",
          checksum,
          startedAt: new Date(),
        },
      });

      await transaction.importedSourceRecord.createMany({
        data: parsedRows.map((row) => ({
          organizationId,
          importBatchId: created.id,
          rowHash: row.rowHash,
          rawData: row.rawData,
          currency: row.currency,
          amount: Math.abs(row.signedAmount),
          transactionDate: row.transactionDate,
          description: row.description,
          reference: row.reference,
          payerPayee: row.payerPayee,
        })),
      });

      const sourceRecords = await transaction.importedSourceRecord.findMany({
        where: { importBatchId: created.id },
        select: {
          id: true,
          rowHash: true,
          amount: true,
          currency: true,
          transactionDate: true,
          description: true,
          reference: true,
          payerPayee: true,
        },
      });
      const rowsByHash = new Map(parsedRows.map((row) => [row.rowHash, row]));

      await transaction.normalizedTransaction.createMany({
        data: sourceRecords.map((record) => ({
          organizationId,
          importBatchId: created.id,
          importedSourceRecordId: record.id,
          type: rowsByHash.get(record.rowHash)?.type ?? "CREDIT",
          amount: record.amount,
          currency: record.currency,
          transactionDate: record.transactionDate,
          description: record.description,
          reference: record.reference,
          payerPayee: record.payerPayee,
          status: "UNRECONCILED",
        })),
      });

      await transaction.importedSourceRecord.updateMany({
        where: { importBatchId: created.id },
        data: { processed: true },
      });

      await transaction.importBatch.update({
        where: { id: created.id },
        data: { status: "COMPLETED", completedAt: new Date() },
      });

      return created;
    });

    return NextResponse.json({
      batchId: batch.id,
      imported: parsedRows.length,
      duplicatesSkipped,
    });
  } catch (error) {
    return authorizationErrorResponse(error);
  }
}
