const common = ["tags", "title", "startsAt", "endsAt", "combinesWith"];
const code = ["appliesOncePerCustomer", "usageLimit"];
const output = [...common, "createdAt", "updatedAt", "status", "asyncUsageCount", "discountClasses"];
const codeOutput = [...output, ...code, "codes", "codesCount"];
const shipping = ["appliesOnOneTimePurchase", "appliesOnSubscription", "minimumRequirement", "destinationSelection", "maximumShippingPrice"];
const bxgy = ["customerBuys", "customerGets"];

export const offerFields = {
  Mutation: [
    "discountCodeFreeShippingCreate", "discountCodeFreeShippingUpdate",
    "discountAutomaticFreeShippingCreate", "discountAutomaticFreeShippingUpdate",
    "discountCodeBxgyCreate", "discountCodeBxgyUpdate",
    "discountAutomaticBxgyCreate", "discountAutomaticBxgyUpdate",
  ],
  DiscountCodeFreeShipping: [...codeOutput, ...shipping, "recurringCycleLimit"],
  DiscountAutomaticFreeShipping: [...output, ...shipping],
  DiscountCountries: ["countries"],
  DiscountCountryAll: ["allCountries"],
  DiscountCodeBxgy: [...codeOutput, ...bxgy, "usesPerOrderLimit"],
  DiscountAutomaticBxgy: [...output, ...bxgy, "usesPerOrderLimit"],
  DiscountCustomerBuys: ["items", "value", "isOneTimePurchase", "isSubscription"],
  DiscountQuantity: ["quantity"],
  DiscountOnQuantity: ["quantity", "effect"],
} as const;

const input = [...common, "context"];
const codeInput = [...input, ...code, "code"];
const shippingInput = ["minimumRequirement", "destination", "maximumShippingPrice"];

export const offerInputs: Record<string, readonly string[]> = {
  DiscountCodeFreeShippingInput: [...codeInput, ...shippingInput],
  DiscountAutomaticFreeShippingInput: [...input, ...shippingInput],
  DiscountCodeBxgyInput: [...codeInput, ...bxgy],
  DiscountAutomaticBxgyInput: [...input, ...bxgy],
  DiscountCustomerBuysInput: ["items", "value"],
  DiscountCustomerBuysValueInput: ["quantity"],
};
