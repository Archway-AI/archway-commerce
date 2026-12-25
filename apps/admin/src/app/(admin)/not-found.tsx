import Link from "next/link";
import { FramePage } from "../../components/frame-page.tsx";
import { BUTTON_SECONDARY } from "../../components/page.tsx";
import { EmptyState } from "../../components/ui.tsx";

/** Inside the menu, so a person who followed an old link can go on. Next's own page would add a second h1 to the title bar's. */
export default function NotFound() {
  return (
    <>
      <FramePage title="Page not found" />
      <EmptyState
        title="This page could not be found."
        description="It may have been deleted, or the link is wrong."
        action={<Link href="/" className={BUTTON_SECONDARY}>Go to Home</Link>}
      />
    </>
  );
}
