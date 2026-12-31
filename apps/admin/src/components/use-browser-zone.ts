"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function useBrowserZone() {
  return useSyncExternalStore(subscribe, browserZone, () => "local time");
}
