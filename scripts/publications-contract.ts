const shared = ["id", "supportsFuturePublishing", "products", "collections", "hasCollection"];

export const publicationFields = {
  QueryRoot: [
    "publication", "publications", "publicationsCount", "publishedProductsCount",
    "channel", "channels", "channelByHandle",
  ],
  Mutation: ["publishablePublish", "publishableUnpublish"],
  Publishable: ["publishedOnPublication", "resourcePublicationsCount", "availablePublicationsCount", "unpublishedPublications"],
  Channel: [...shared, "handle", "name", "productsCount"],
  Publication: [...shared, "channels", "autoPublish", "includedProducts", "includedProductsCount"],
} as const;

export const publicationInputs: Record<string, readonly string[]> = {
  PublicationInput: ["publicationId", "publishDate"],
};
