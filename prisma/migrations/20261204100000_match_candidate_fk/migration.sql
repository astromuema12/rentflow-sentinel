-- Enforce that a proposed match points at a real source record in the same
-- organization. NOT VALID keeps the migration safe on existing deployments
-- that may already contain orphaned rows; new writes are enforced immediately.
ALTER TABLE "ProposedTransactionMatch"
ADD CONSTRAINT "ProposedTransactionMatch_candidateId_organizationId_fkey"
FOREIGN KEY ("candidateId", "organizationId")
REFERENCES "ImportedSourceRecord"("id", "organizationId")
ON DELETE RESTRICT ON UPDATE CASCADE
NOT VALID;

CREATE INDEX "ProposedTransactionMatch_candidateId_idx"
ON "ProposedTransactionMatch"("candidateId");
