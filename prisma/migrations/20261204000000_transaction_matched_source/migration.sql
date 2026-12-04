-- Link an accepted proposed match back to the source record it was matched against.
-- Previously, accepting a match marked the transaction MATCHED but left no record
-- of which imported source record it was reconciled with.
ALTER TABLE "NormalizedTransaction"
ADD COLUMN "matchedSourceRecordId" TEXT;

CREATE INDEX "NormalizedTransaction_matchedSourceRecordId_idx"
ON "NormalizedTransaction"("matchedSourceRecordId");

ALTER TABLE "NormalizedTransaction"
ADD CONSTRAINT "NormalizedTransaction_matchedSourceRecordId_organizationId_fkey"
FOREIGN KEY ("matchedSourceRecordId", "organizationId")
REFERENCES "ImportedSourceRecord"("id", "organizationId")
ON DELETE RESTRICT ON UPDATE CASCADE;
