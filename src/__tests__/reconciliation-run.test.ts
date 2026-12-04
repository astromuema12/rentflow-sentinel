import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  getPrisma: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/prisma", () => ({ getPrisma: mocks.getPrisma }));

import { MembershipRole, UserAccountType } from "@prisma/client";
import { POST as runReconciliation } from "@/app/api/organizations/[organizationId]/reconciliation/run/route";

const database = {
  user: { findUnique: vi.fn() },
  organizationMembership: { findUnique: vi.fn() },
  importedSourceRecord: { findMany: vi.fn(), update: vi.fn() },
  normalizedTransaction: {
    findMany: vi.fn(),
    create: vi.fn(),
  },
  reconciliationRun: { create: vi.fn(), update: vi.fn() },
  proposedTransactionMatch: { createMany: vi.fn() },
  reconciliationException: { create: vi.fn() },
};

function request() {
  return new Request("http://localhost/api/reconciliation/run", {
    method: "POST",
    headers: { Origin: "http://localhost:3000" },
  });
}

function routeParams() {
  return { params: Promise.resolve({ organizationId: "org-a" }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
  mocks.getPrisma.mockReturnValue(database);
  mocks.auth.mockResolvedValue({
    user: { id: "operator-1", sessionVersion: 0 },
  });
  database.user.findUnique.mockResolvedValue({
    id: "operator-1",
    email: "operator@example.test",
    accountType: UserAccountType.LANDLORD,
    isActive: true,
    sessionVersion: 0,
  });
  database.organizationMembership.findUnique.mockResolvedValue({
    role: MembershipRole.OPERATOR,
    organization: { isActive: true },
  });
  database.reconciliationRun.create.mockResolvedValue({ id: "run-1" });
  database.reconciliationRun.update.mockResolvedValue({ id: "run-1" });
  database.proposedTransactionMatch.createMany.mockResolvedValue({ count: 1 });
  database.reconciliationException.create.mockResolvedValue({ id: "exc-1" });
  database.normalizedTransaction.create.mockResolvedValue({ id: "txn-new" });
  database.importedSourceRecord.update.mockResolvedValue({});
});

describe("reconciliation run", () => {
  it("never proposes the source record a transaction was created from", async () => {
    database.importedSourceRecord.findMany
      // unlinked source records to normalize
      .mockResolvedValueOnce([])
      // candidate source records for matching
      .mockResolvedValueOnce([
        { id: "source-own", amount: 1200, payerPayee: "Jane" },
        { id: "source-other", amount: 1200, payerPayee: "Jane" },
      ]);

    database.normalizedTransaction.findMany
      // existing normalized transactions
      .mockResolvedValueOnce([])
      // transactions awaiting a match
      .mockResolvedValueOnce([
        {
          id: "txn-1",
          importedSourceRecordId: "source-own",
          amount: 1200,
          payerPayee: "Jane",
        },
      ])
      // already-matched source records
      .mockResolvedValueOnce([]);

    const response = await runReconciliation(request(), routeParams());
    const body = await response.json();

    expect(response.status).toBe(200);
    const created =
      database.proposedTransactionMatch.createMany.mock.calls[0][0].data;
    expect(created).toHaveLength(1);
    expect(created[0].candidateId).toBe("source-other");
    expect(
      created.map((row: { candidateId: string }) => row.candidateId),
    ).not.toContain("source-own");
    expect(body.suggestedMatches).toBe(1);
  });

  it("records an unmatchable exception when no candidate exists", async () => {
    database.importedSourceRecord.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "source-own", amount: 1200, payerPayee: "Jane" },
      ]);
    database.normalizedTransaction.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "txn-1",
          importedSourceRecordId: "source-own",
          amount: 1200,
          payerPayee: "Jane",
        },
      ])
      .mockResolvedValueOnce([]);

    const response = await runReconciliation(request(), routeParams());

    expect(response.status).toBe(200);
    expect(database.proposedTransactionMatch.createMany).not.toHaveBeenCalled();
    expect(database.reconciliationException.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          normalizedTransactionId: "txn-1",
          exceptionType: "UNMATCHABLE",
        }),
      }),
    );
  });
});
