// The section types of a landing page, as Shopify metaobject definitions, so vercel/shop and Hydrogen read them through the Storefront API
// unchanged (`metaobjects(type: "section_hero")`, `page.metafield(namespace: "archway", key: "sections").references`).
// A landing page is an ordinary page that carries one metafield, archway.sections, a `list.metaobject_reference` whose order is the page's order.
import type { FieldDefinition } from "../../db/schema.ts";

export const SECTIONS_NAMESPACE = "archway";
export const SECTIONS_KEY = "sections";
export const SECTIONS_TYPE = "list.metaobject_reference";
export const MAX_SECTIONS = 50;

const f = (key: string, name: string, type: string, required = false, validations: unknown[] = []): FieldDefinition => ({ key, name, type, required, validations });

export type SectionDefinition = { type: string; name: string; description: string; displayNameKey: string; fieldDefinitions: FieldDefinition[]; renderable: boolean };

export const SECTION_DEFINITIONS: SectionDefinition[] = [
  {
    type: "section_hero", name: "Hero", description: "A headline over an image with one button.", displayNameKey: "heading", renderable: true,
    fieldDefinitions: [
      f("heading", "Heading", "single_line_text_field", true), f("subheading", "Subheading", "multi_line_text_field"), f("image", "Image", "file_reference"),
      f("cta_label", "Button label", "single_line_text_field"), f("cta_url", "Button link", "url"),
    ],
  },
  {
    type: "section_product_grid", name: "Product grid", description: "A grid of chosen products.", displayNameKey: "heading", renderable: true,
    fieldDefinitions: [f("heading", "Heading", "single_line_text_field", true), f("products", "Products", "list.product_reference", true), f("columns", "Columns", "number_integer")],
  },
  {
    type: "section_collection_list", name: "Collection list", description: "Tiles that link to chosen collections.", displayNameKey: "heading", renderable: true,
    fieldDefinitions: [f("heading", "Heading", "single_line_text_field", true), f("collections", "Collections", "list.collection_reference", true)],
  },
  {
    type: "section_rich_text", name: "Rich text", description: "A heading and a block of formatted text.", displayNameKey: "heading", renderable: true,
    fieldDefinitions: [f("heading", "Heading", "single_line_text_field"), f("body", "Body", "rich_text_field", true)],
  },
  {
    type: "section_image_with_text", name: "Image with text", description: "An image beside text, on the left or the right.", displayNameKey: "heading", renderable: true,
    fieldDefinitions: [
      f("heading", "Heading", "single_line_text_field", true), f("body", "Body", "multi_line_text_field"), f("image", "Image", "file_reference", true),
      f("image_position", "Image position (left or right)", "single_line_text_field"), f("cta_label", "Button label", "single_line_text_field"), f("cta_url", "Button link", "url"),
    ],
  },
  {
    type: "section_faq", name: "FAQ", description: "A list of questions and answers.", displayNameKey: "heading", renderable: true,
    fieldDefinitions: [f("heading", "Heading", "single_line_text_field", true), f("items", "Questions", "list.metaobject_reference", true)],
  },
  {
    type: "section_featured_collection", name: "Featured collection", description: "A collection with a heading.", displayNameKey: "heading", renderable: true,
    fieldDefinitions: [f("heading", "Heading", "single_line_text_field", true), f("collection", "Collection", "collection_reference", true)],
  },
  {
    type: "section_testimonials", name: "Testimonials", description: "Customer quotations in display order.", displayNameKey: "heading", renderable: true,
    fieldDefinitions: [f("heading", "Heading", "single_line_text_field", true), f("quotes", "Quotations", "list.single_line_text_field", true)],
  },
  {
    type: "section_newsletter_signup", name: "Newsletter signup", description: "An invitation to subscribe.", displayNameKey: "heading", renderable: true,
    fieldDefinitions: [f("heading", "Heading", "single_line_text_field", true), f("body", "Description", "multi_line_text_field"), f("button_label", "Button label", "single_line_text_field")],
  },
  // Not a section of its own: the entries a FAQ section lists.
  {
    type: "faq_item", name: "FAQ item", description: "One question and its answer.", displayNameKey: "question", renderable: false,
    fieldDefinitions: [f("question", "Question", "single_line_text_field", true), f("answer", "Answer", "multi_line_text_field", true)],
  },
];

/** The metaobject types a landing page may list. */
export const SECTION_TYPES: readonly string[] = SECTION_DEFINITIONS.filter((d) => d.renderable).map((d) => d.type);
export const isSectionType = (type: string) => SECTION_TYPES.includes(type);
