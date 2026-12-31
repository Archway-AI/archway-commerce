import type { ReactNode } from "react";
import { CustomerResults } from "./merge-result.tsx";

export default function CustomerLayout({ children }: { children: ReactNode }) {
  return <CustomerResults>{children}</CustomerResults>;
}
