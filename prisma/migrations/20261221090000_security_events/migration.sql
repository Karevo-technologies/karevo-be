-- One log of every sign-in and security event, for all three realms (docs/DECISIONS.md, D-38).

-- CreateTable
CREATE TABLE "SecurityEvent" (
    "id" UUID NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "realm" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "actorId" UUID,
    "orgId" UUID,
    "sessionId" UUID,
    "emailHash" TEXT,
    "emailHint" TEXT,
    "ip" TEXT,
    "forwardedFor" TEXT,
    "userAgent" TEXT,
    "device" TEXT,
    "method" TEXT,
    "path" TEXT,
    "reason" TEXT,
    "metadata" JSONB,

    CONSTRAINT "SecurityEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SecurityEvent_occurredAt_idx" ON "SecurityEvent"("occurredAt" DESC);
CREATE INDEX "SecurityEvent_realm_event_occurredAt_idx" ON "SecurityEvent"("realm", "event", "occurredAt" DESC);
CREATE INDEX "SecurityEvent_outcome_occurredAt_idx" ON "SecurityEvent"("outcome", "occurredAt" DESC);
CREATE INDEX "SecurityEvent_actorId_occurredAt_idx" ON "SecurityEvent"("actorId", "occurredAt" DESC);
CREATE INDEX "SecurityEvent_emailHash_occurredAt_idx" ON "SecurityEvent"("emailHash", "occurredAt" DESC);
CREATE INDEX "SecurityEvent_ip_occurredAt_idx" ON "SecurityEvent"("ip", "occurredAt" DESC);

-- Append-only, like the other audit tables (D-27).
CREATE TRIGGER "SecurityEvent_append_only"
  BEFORE UPDATE OR DELETE ON "SecurityEvent"
  FOR EACH ROW EXECUTE FUNCTION karevo_audit_append_only();
