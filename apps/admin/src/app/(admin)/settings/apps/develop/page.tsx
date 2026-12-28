import type { Metadata } from "next";
import AppsPage from "../page.tsx";

export const metadata: Metadata = { title: "Develop apps" };
export const dynamic = "force-dynamic";

export default function DevelopAppsPage() {
  return <AppsPage searchParams={Promise.resolve({ develop: "1" })} />;
}
