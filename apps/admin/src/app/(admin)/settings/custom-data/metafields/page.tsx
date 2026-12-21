import { redirect } from "next/navigation";

// The breadcrumb for a definitions screen links here; the list of resource types is on the Metafields and metaobjects page.
export default function MetafieldsIndexPage() {
  redirect("/settings/custom-data");
}
