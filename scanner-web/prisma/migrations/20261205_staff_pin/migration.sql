-- Additive only. Apply to a copied database first; do not run db push.
BEGIN;
CREATE TABLE "StaffPin" (
  "id" TEXT PRIMARY KEY,
  "ownerId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "pinDigest" TEXT UNIQUE,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "StaffPin_ownerId_idx" ON "StaffPin" ("ownerId");
CREATE TABLE "StaffPinSession" (
  "digest" TEXT PRIMARY KEY,
  "staffId" TEXT NOT NULL REFERENCES "StaffPin"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "expiresAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "StaffPinSession_staffId_idx" ON "StaffPinSession" ("staffId");
CREATE INDEX "StaffPinSession_expiresAt_idx" ON "StaffPinSession" ("expiresAt");
CREATE TABLE "StaffPinLimit" (
  "key" TEXT PRIMARY KEY,
  "until" TIMESTAMP(3) NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX "StaffPinLimit_until_idx" ON "StaffPinLimit" ("until");
CREATE TABLE "StaffIntake" (
  "id" TEXT PRIMARY KEY,
  "staffId" TEXT NOT NULL REFERENCES "StaffPin"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "ownerId" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "records" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "historyId" TEXT UNIQUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedAt" TIMESTAMP(3)
);
CREATE INDEX "StaffIntake_ownerId_status_createdAt_idx" ON "StaffIntake" ("ownerId", "status", "createdAt");
COMMIT;
