export const editorialFields: Record<string, readonly string[]> = {
  Article: [
    "id", "defaultCursor", "handle", "title", "author", "blog", "body", "summary", "tags", "image",
    "createdAt", "updatedAt", "isPublished", "publishedAt", "metafield", "metafields", "translations",
  ],
  ArticleAuthor: ["name"],
  Blog: ["id", "handle", "title", "createdAt", "updatedAt", "articles", "articlesCount", "tags", "metafield", "metafields"],
  Page: [
    "id", "defaultCursor", "title", "handle", "body", "bodySummary", "createdAt", "updatedAt",
    "templateSuffix", "publishedAt", "isPublished", "metafield", "metafields", "translations",
  ],
};

const articleFields = ["blogId", "handle", "body", "summary", "isPublished", "publishDate", "tags", "image", "title", "author"];
const blogFields = ["handle", "title"];
const pageFields = ["handle", "body", "isPublished", "publishDate", "templateSuffix", "title"];

export const editorialInputs: Record<string, readonly string[]> = {
  ArticleCreateInput: articleFields,
  ArticleUpdateInput: [...articleFields, "redirectNewHandle"],
  AuthorInput: ["name"],
  BlogCreateInput: blogFields,
  BlogUpdateInput: [...blogFields, "redirectNewHandle", "redirectArticles"],
  PageCreateInput: pageFields,
  PageUpdateInput: [...pageFields, "redirectNewHandle"],
};
