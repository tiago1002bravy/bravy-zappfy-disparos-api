-- CreateTable
CREATE TABLE "PhoneOptOut" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'chat-bullq',
    "reason" TEXT,
    "optedOutAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PhoneOptOut_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PhoneOptOut_tenantId_phone_key" ON "PhoneOptOut"("tenantId", "phone");

-- CreateIndex
CREATE INDEX "PhoneOptOut_tenantId_optedOutAt_idx" ON "PhoneOptOut"("tenantId", "optedOutAt");

-- AddForeignKey
ALTER TABLE "PhoneOptOut" ADD CONSTRAINT "PhoneOptOut_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
