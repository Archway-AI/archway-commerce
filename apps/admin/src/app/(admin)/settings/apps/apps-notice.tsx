"use client";

// The answer to a change made in the Apps list (an uninstall). It lives above the list, in the page, not inside the table: the table leaves the page
// when the change empties the view ("No installed apps"), and a notice kept inside it would go with it.
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { NoticeBanner, type Notice } from "./apps-ui.tsx";

type AppsNotice = { notice: Notice | null; setNotice: (notice: Notice | null) => void };
const AppsNoticeContext = createContext<AppsNotice>({ notice: null, setNotice: () => {} });

export function AppsNoticeProvider({ children }: { children: ReactNode }) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const value = useMemo(() => ({ notice, setNotice }), [notice]);
  return <AppsNoticeContext.Provider value={value}>{children}</AppsNoticeContext.Provider>;
}

export const useAppsNotice = () => useContext(AppsNoticeContext);

export function AppsNoticeBanner() {
  return <NoticeBanner notice={useAppsNotice().notice} />;
}
