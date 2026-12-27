export const giftCardFields: Record<string, readonly string[]> = {
  GiftCard: [
    "id", "lastCharacters", "maskedCode", "initialValue", "balance", "enabled", "isRedeemable", "expiresOn",
    "deactivatedAt", "createdAt", "updatedAt", "note", "order", "crossCurrencyRedemptionStrategy",
  ],
};

export const giftCardInputs: Record<string, readonly string[]> = {
  GiftCardUpdateInput: ["note", "expiresOn"],
};
