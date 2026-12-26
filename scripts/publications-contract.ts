const shared = ["id", "supportsFuturePublishing", "products", "collections", "hasCollection"];

export const publicationFields = {
  QueryRoot: [
    "publication", "publications", "publicationsCount", "publishedProductsCount",
    "channel", "channels", "channelByHandle",
  ],
  Mutation: ["channelUpdate", "publicationUpdate", "publishablePublish", "publishableUnpublish"],
  Publishable: ["publishedOnPublication", "resourcePublicationsCount", "availablePublicationsCount", "unpublishedPublications"],
  Channel: [...shared, "handle", "name", "accountId", "accountName", "productsCount"],
  Publication: [...shared, "channels", "autoPublish", "includedProducts", "includedProductsCount"],
} as const;

export const publicationInputs: Record<string, readonly string[]> = {
  ChannelUpdateInput: ["accountId", "accountName"],
  PublicationUpdateInput: ["publishablesToAdd", "publishablesToRemove"],
  PublicationInput: ["publicationId", "publishDate"],
};
