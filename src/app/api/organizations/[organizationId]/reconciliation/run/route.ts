import { NextResponse } from "next/server";
import { getPrisma } from "@/lib/prisma";
import {
  authorizationErrorResponse,
  requireOrganizationAccess,
} from "@/lib/auth/authorization";
import { MembershipRole } from "@prisma/client";
import { isSameOriginRequest } from "@/lib/http";

const MAX_CANDIDATES_PER_TRANSACTION = 3;

function normalizeParty(value: string | null): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ organizationId: string }> },
) {
  try {
    if (!isSameOriginRequest(request)) {
      return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
    }

    const { organizationId } = await params;
    const actor = await requireOrganizationAccess(
      organizationId,
      MembershipRole.OPERATOR,
    );

    const prisma = getPrisma();

    const unlinkedSourceRecords = await prisma.importedSourceRecord.findMany({
      where: {
        organizationId,
        normalizedTransaction: null,
      },
    });

    const existingNormalized = await prisma.normalizedTransaction.findMany({
      where: { organizationId },
      select: { importedSourceRecordId: true },
    });
    const linkedIds = new Set(
      existingNormalized.map((t) => t.importedSourceRecordId).filter(Boolean),
    );

    const toProcess = unlinkedSourceRecords.filter((r) => !linkedIds.has(r.id));

    const run = await prisma.reconciliationRun.create({
      data: {
        organizationId,
        runById: actor.id,
        status: "RUNNING",
        startedAt: new Date(),
      },
    });

    try {
      // 1. Normalize any source records that do not yet have a transaction.
      for (const record of toProcess) {
        const raw = record.rawData as Record<string, unknown>;
        const rawType = raw.Type ?? raw.type ?? raw.TRANSACTION_TYPE;
        const typeStr =
          typeof rawType === "string" ? rawType.toUpperCase() : "";
        const type =
          typeStr === "DEBIT" || typeStr === "DR" ? "DEBIT" : "CREDIT";

        await prisma.normalizedTransaction.create({
          data: {
            organizationId,
            importBatchId: record.importBatchId,
            importedSourceRecordId: record.id,
            type,
            amount: record.amount,
            currency: record.currency,
            transactionDate: record.transactionDate,
            description: record.description,
            reference: record.reference,
            payerPayee: record.payerPayee,
            status: "UNRECONCILED",
          },
        });
        await prisma.importedSourceRecord.update({
          where: { id: record.id },
          data: { processed: true },
        });
      }

      // 2. Find transactions that still need a match.
      const unlinkedTxns = await prisma.normalizedTransaction.findMany({
        where: {
          organizationId,
          status: "UNRECONCILED",
          proposedMatches: { none: {} },
        },
        select: {
          id: true,
          importedSourceRecordId: true,
          amount: true,
          payerPayee: true,
        },
      });

      // 3. Load candidate source records, excluding ones already matched so a
      //    single source record cannot be consumed by multiple transactions.
      const sourceRecords = await prisma.importedSourceRecord.findMany({
        where: { organizationId },
        select: { id: true, amount: true, payerPayee: true },
      });
      const alreadyMatched = await prisma.normalizedTransaction.findMany({
        where: { organizationId, matchedSourceRecordId: { not: null } },
        select: { matchedSourceRecordId: true },
      });
      const consumedSourceIds = new Set(
        alreadyMatched
          .map((t) => t.matchedSourceRecordId)
          .filter((id): id is string => Boolean(id)),
      );

      let matchesCreated = 0;
      let unmatched = 0;

      for (const txn of unlinkedTxns) {
        const txnParty = normalizeParty(txn.payerPayee);
        const candidates = sourceRecords.filter((sr) => {
          // Never match a transaction against the record it was created from.
          if (sr.id === txn.importedSourceRecordId) return false;
          // Do not reuse a source record that already backs an accepted match.
          if (consumedSourceIds.has(sr.id)) return false;
          if (Math.abs(Number(sr.amount) - Number(txn.amount)) >= 0.01) {
            return false;
          }
          // Require the same counterparty when one is present on both sides.
          const srParty = normalizeParty(sr.payerPayee);
          return txnParty === null || srParty === null || txnParty === srParty;
        });

        if (candidates.length === 0) {
          unmatched += 1;
          await prisma.reconciliationException.create({
            data: {
              organizationId,
              reconciliationRunId: run.id,
              normalizedTransactionId: txn.id,
              exceptionType: "UNMATCHABLE",
              details: {
                reason: "No candidate source record matched this transaction.",
              },
            },
          });
          continue;
        }

        const selected = candidates.slice(0, MAX_CANDIDATES_PER_TRANSACTION);
        await prisma.proposedTransactionMatch.createMany({
          data: selected.map((candidate) => ({
            organizationId,
            reconciliationRunId: run.id,
            normalizedTransactionId: txn.id,
            candidateId: candidate.id,
            confidence: "HIGH" as const,
            score: 0.8,
            matchCriteria: { amount: true, payerPayee: true },
            status: "PROPOSED" as const,
          })),
          skipDuplicates: true,
        });
        matchesCreated += selected.length;
      }

      await prisma.reconciliationRun.update({
        where: { id: run.id },
        data: {
          status: "COMPLETED",
          completedAt: new Date(),
          summary: {
            processed: toProcess.length,
            total: unlinkedSourceRecords.length,
            transactionsEvaluated: unlinkedTxns.length,
            matchesCreated,
            unmatched,
          },
        },
      });

      return NextResponse.json({
        runId: run.id,
        processed: toProcess.length,
        suggestedMatches: matchesCreated,
        unmatched,
      });
    } catch (error) {
      // Do not leave a run stuck in RUNNING when matching fails midway.
      await prisma.reconciliationRun
        .update({
          where: { id: run.id },
          data: { status: "FAILED", completedAt: new Date() },
        })
        .catch(() => undefined);
      throw error;
    }
  } catch (error) {
    return authorizationErrorResponse(error);
  }
}
