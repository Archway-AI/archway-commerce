import { redirect } from "next/navigation";

/** /settings/archway is the Archway Commerce group of the Settings index. */
export default function ArchwayCommerce() {
  redirect("/settings#archway-commerce");
}
