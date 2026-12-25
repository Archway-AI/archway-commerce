import { redirect } from "next/navigation";

export default function CustomReportsIndexPage(): never {
  redirect("/reports#custom-reports");
}
