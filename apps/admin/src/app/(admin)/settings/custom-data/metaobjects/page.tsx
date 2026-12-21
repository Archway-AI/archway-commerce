import { redirect } from "next/navigation";

// Keep old links working now that Metafields and metaobjects lists the definitions.
export default function MetaobjectDefinitionsPage() {
  redirect("/settings/custom-data");
}
