const common = ["tags", "title", "startsAt", "endsAt", "combinesWith"];
const code = ["appliesOncePerCustomer", "usageLimit"];
const output = [...common, "status", "asyncUsageCount", "discountClasses"];
const codeOutput = [...output, ...code, "codes", "codesCount"];
const shipping = ["minimumRequirement", "destinationSelection", "maximumShippingPrice"];
const bxgy = ["customerBuys", "customerGets"];

export const offerFields = {
  Mutation: [
    "discountCodeFreeShippingCreate", "discountCodeFreeShippingUpdate",
    "discountAutomaticFreeShippingCreate", "discountAutomaticFreeShippingUpdate",
    "discountCodeBxgyCreate", "discountCodeBxgyUpdate",
    "discountAutomaticBxgyCreate", "discountAutomaticBxgyUpdate",
  ],
  DiscountCodeFreeShipping: [...codeOutput, ...shipping],
  DiscountAutomaticFreeShipping: [...output, ...shipping],
  DiscountCountries: ["countries"],
  DiscountCountryAll: ["allCountries"],
  DiscountCodeBxgy: [...codeOutput, ...bxgy],
  DiscountAutomaticBxgy: [...output, ...bxgy],
  DiscountCustomerBuys: ["items", "value"],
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
