export const customerConsentFields = {
  CustomerEmailAddress: ["emailAddress", "marketingOptInLevel", "marketingState", "marketingUpdatedAt", "sourceLocation", "validFormat"],
  CustomerPhoneNumber: ["phoneNumber", "smsMarketingConsent"],
  CustomerSmsMarketingConsent: ["collectedFrom", "optInLevel", "sourceLocation", "state", "updatedAt"],
} as const;
