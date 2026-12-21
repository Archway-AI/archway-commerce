// Search fields shared by the Storefront articles, blogs and pages connections.
import { and, asc, desc, eq, gt, gte, ilike, lt, lte, not, or, sql, type SQL } from "drizzle-orm";
import { articles, blogs, pages } from "../db/schema.ts";

// A page is public when it is published and its scheduled publish time, if any, has passed (db/0172).
export const publicPage = and(eq(pages.published, true), sql`(${pages.publishedAt} is null or ${pages.publishedAt} <= now())`)!;
export const publicBlog = lte(blogs.publishedAt, sql`now()`);
export const publicArticle = and(publicBlog, lte(articles.publishedAt, sql`now()`));
export const articleBlogJoin = and(eq(blogs.orgId, articles.orgId), eq(blogs.id, articles.blogId));

const comparators = { ">": gt, ">=": gte, "<": lt, "<=": lte, "": eq } as const;
const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

// Each term is a condition every row is tried against, so only this many are read, as a product search reads 100 words (port.ts). A query cut inside
// parentheses matches nothing, as one that never closes them does.
const MAX_TERMS = 100;

type Group = { terms: SQL[][]; alternative: boolean; negateNext: boolean; excluded: boolean };
const group = (excluded = false): Group => ({ terms: [], alternative: false, negateNext: false, excluded });
const condition = (g: Group) => and(...g.terms.map(alternatives => or(...alternatives)));

function addTerm(g: Group, predicate: SQL) {
  const term = g.negateNext ? not(predicate) : predicate;
  if (g.alternative && g.terms.length) g.terms[g.terms.length - 1].push(term);
  else g.terms.push([term]);
  g.alternative = false;
  g.negateNext = false;
}

export function editorialQuery(resource: "article" | "blog" | "page", query?: string | null, relevance = false) {
  const table = { article: articles, blog: blogs, page: pages }[resource];
  const scores: SQL[] = [];
  const parents: Group[] = [];
  let current = group();
  let valid = true;
  let terms = 0;
  // OR binds tighter than explicit or implied AND. Each parenthesized query is one term in its parent.
  const tokens = /[()]|-(?=\S)|NOT(?=\s)|(?:(\w+):)?(>=|<=|>|<)?(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^\s()\\])+))/g;
  for (const term of (query ?? "").matchAll(tokens)) {
    if (term[0] === "OR") { current.alternative = true; continue; }
    if (term[0] === "AND") continue;
    if (term[0] === "-" || term[0] === "NOT") { current.negateNext = !current.negateNext; continue; }
    if (term[0] === "(") {
      parents.push(current);
      current = group(current.excluded !== current.negateNext);
      continue;
    }
    if (term[0] === ")") {
      const inner = condition(current);
      const parent = parents.pop();
      if (!inner || !parent) { valid = false; break; }
      current = parent;
      addTerm(current, inner);
      continue;
    }
    if (++terms > MAX_TERMS) break;
    const [, field, comparison = "", quoted, single, bare] = term;
    const value = (quoted ?? single ?? bare).replace(/\\(.)/g, "$1");
    const prefix = value.endsWith("*");
    const exact = escapeLike(prefix ? value.slice(0, -1) : value) + (prefix ? "%" : "");
    if (relevance && current.excluded === current.negateNext && (!field || field === "title" || field === "handle")) {
      const termText = prefix ? value.slice(0, -1) : value;
      const pattern = `%${escapeLike(termText)}%`;
      scores.push(sql`case when lower(${table.title}) = lower(${termText}) then 4
        when ${table.title} ilike ${pattern} then 3
        when lower(${table.handle}) = lower(${termText}) then 2
        when ${table.handle} ilike ${pattern} then 1 else 0 end`);
    }
    let filter: SQL;
    if ((field === "tag" || field === "tag_not") && resource === "article") {
      const hasTag = sql`exists (select 1 from unnest(${articles.tags}) as tag(value) where tag.value ilike ${exact})`;
      filter = field === "tag" ? hasTag : not(hasTag);
    } else if (field === "author" && resource === "article") filter = ilike(articles.authorName, exact);
    else if (field === "blog_title" && resource === "article") filter = ilike(blogs.title, exact);
    else if (field === "handle") filter = ilike(table.handle, exact);
    else if (field === "title") filter = ilike(table.title, exact);
    else if (field === "created_at" || field === "updated_at") {
      const date = new Date(value);
      const column = field === "created_at" ? table.createdAt : table.updatedAt;
      if (Number.isNaN(date.getTime())) filter = sql`false`;
      else if (!comparison && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
        filter = and(gte(column, date), lt(column, new Date(date.getTime() + 86_400_000)))!;
      } else filter = comparators[comparison as keyof typeof comparators](column, date);
    } else {
      const pattern = `%${exact}%`;
      filter = or(ilike(table.title, pattern), ilike(table.handle, pattern),
        resource === "article" ? ilike(articles.contentHtml, pattern) : undefined,
        resource === "page" ? ilike(pages.bodyHtml, pattern) : undefined)!;
    }
    addTerm(current, filter);
  }
  const orderBy = scores.length ? [desc(sql.join(scores, sql` + `)), asc(table.legacyId)] : [asc(table.legacyId)];
  return { where: valid && !parents.length ? condition(current) : sql`false`, orderBy };
}
