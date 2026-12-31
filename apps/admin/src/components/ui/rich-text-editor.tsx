"use client";

import dynamic from "next/dynamic";
import { EDITOR_FRAME, type RichTextEditorProps } from "./rich-text-frame.ts";

function RichTextEditorSkeleton() {
  return (
    <div className={EDITOR_FRAME} aria-busy="true" data-testid="rich-text-skeleton">
      <div className="border-b border-line bg-surface px-2 py-1">
        <div className="h-7 w-32 animate-pulse rounded-[var(--radius-sm)] bg-surface-strong" />
      </div>
      <div className="min-h-[150px]" />
    </div>
  );
}

export const RichTextEditor = dynamic<RichTextEditorProps>(() => import("./tiptap-editor.tsx"), {
  ssr: false,
  loading: RichTextEditorSkeleton,
});
