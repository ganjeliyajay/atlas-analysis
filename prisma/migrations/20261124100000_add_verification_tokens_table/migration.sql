-- CreateTable: verification_tokens
CREATE TABLE IF NOT EXISTS "verification_tokens" (
    "id" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'email_verification',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "verification_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "verification_tokens_tokenHash_key" ON "verification_tokens"("tokenHash");
CREATE INDEX IF NOT EXISTS "verification_tokens_identifier_type_idx" ON "verification_tokens"("identifier", "type");
CREATE INDEX IF NOT EXISTS "verification_tokens_tokenHash_idx" ON "verification_tokens"("tokenHash");

-- Grants and permissions
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."verification_tokens" TO atlas_app;
REVOKE ALL ON TABLE public."verification_tokens" FROM PUBLIC;
REVOKE ALL ON TABLE public."verification_tokens" FROM atlas_ops;
