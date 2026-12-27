const filterFields = ["localizedName", "multiValue", "queryName"] as const;

export const segmentMemberFields = {
  QueryRoot: [
    "customerSegmentMembers", "customerSegmentMembership",
    "segmentFilters", "segmentFilterSuggestions", "segmentValueSuggestions",
  ],
  Mutation: [],
  CustomerSegmentMemberConnection: ["edges", "pageInfo", "statistics", "totalCount"],
  CustomerSegmentMember: [
    "amountSpent", "createdAt", "defaultAddress", "defaultEmailAddress", "defaultPhoneNumber",
    "displayName", "firstName", "id", "lastName", "lastOrderId", "note", "numberOfOrders",
  ],
  SegmentMembershipResponse: ["memberships"],
  SegmentMembership: ["segmentId", "isMember"],
  SegmentStatistics: ["attributeStatistics"],
  SegmentAttributeStatistics: ["average", "sum"],
  SegmentFilter: filterFields,
  SegmentEnumFilter: filterFields,
  SegmentAssociationFilter: filterFields,
  SegmentFloatFilter: [...filterFields, "minRange", "maxRange"],
  SegmentIntegerFilter: [...filterFields, "minRange", "maxRange"],
  SegmentValue: ["localizedValue", "queryName"],
} as const;

export const segmentMemberInputs: Record<string, readonly string[]> = {};
