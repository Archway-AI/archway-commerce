import { redirect } from "next/navigation";

/** Old links to /settings/organization open General, where the store's details live. */
export default function OrganizationPage() {
  redirect("/settings/general");
}
