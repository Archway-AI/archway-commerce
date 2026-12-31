"use client";

import { useEffect, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Bold, Code2, Italic, Link2, List, ListOrdered, RemoveFormatting, Underline as UnderlineIcon } from "lucide-react";
import { cn } from "../../lib/cn.ts";
import { Button } from "./button.tsx";
import { Input, Textarea } from "./input.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./popover.tsx";
import { SimpleSelect } from "./select.tsx";
import { SimpleTooltip } from "./tooltip.tsx";

const BLOCK_OPTIONS = [
  { value: "p", label: "Paragraph" },
  { value: "h2", label: "Heading 2" },
  { value: "h3", label: "Heading 3" },
  { value: "h4", label: "Heading 4" },
] as const;

export function RichTextEditor({
  id,
  value,
  onChange,
  placeholder = "Write a product description...",
  ariaLabel = "Description",
  preserveSource = false,
  wordToolbar = false,
}: {
  id?: string | undefined;
  value: string;
  onChange: (html: string, empty?: boolean) => void;
  placeholder?: string | undefined;
  ariaLabel?: string | undefined;
  preserveSource?: boolean;
  wordToolbar?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [sourceMode, setSourceMode] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [2, 3, 4] },
        link: { openOnClick: false, HTMLAttributes: { rel: "noopener noreferrer" } },
      }),
    ],
    content: value || "",
    immediatelyRender: false,
    editorProps: {
      attributes: {
        id: id ?? "rich-text-editor",
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": ariaLabel,
        "data-testid": "rich-text-content",
        class: `tiptap-editor min-h-[150px] px-3 py-2.5 ${wordToolbar ? "text-sm" : "text-[13px]"} text-fg outline-none`,
      },
    },
    onCreate({ editor: ed }) {
      if (preserveSource && value.includes("<") && ed.getHTML() !== value.trim()) {
        setSourceMode(true);
      }
    },
    onUpdate({ editor: ed }) {
      onChange(ed.getHTML(), ed.isEmpty);
    },
  });

  // Sync external discards or initial load changes when not typing.
  useEffect(() => {
    if (!editor || sourceMode) return;
    if (editor.getHTML() !== value && (value !== "" || editor.getText().trim() !== "")) {
      editor.commands.setContent(value || "", { emitUpdate: false });
    }
  }, [editor, value, sourceMode]);

  const currentBlock = editor?.isActive("heading", { level: 2 })
    ? "h2"
    : editor?.isActive("heading", { level: 3 })
      ? "h3"
      : editor?.isActive("heading", { level: 4 })
        ? "h4"
        : "p";

  function applyBlock(next: string) {
    if (!editor) return;
    const chain = editor.chain().focus();
    if (next === "p") chain.setParagraph().run();
    else if (next === "h2") chain.toggleHeading({ level: 2 }).run();
    else if (next === "h3") chain.toggleHeading({ level: 3 }).run();
    else if (next === "h4") chain.toggleHeading({ level: 4 }).run();
  }

  function applyLink() {
    if (!editor) return;
    const url = linkUrl.trim();
    if (!url) {
      editor.chain().focus().unsetLink().run();
    } else if (/^(https?:\/\/|mailto:|\/)/i.test(url)) {
      editor.chain().focus().extendMarkRange("link").setLink({ href: url }).run();
    }
    setLinkOpen(false);
    setLinkUrl("");
  }

  const tbBtn = (active: boolean) =>
    cn(
      "inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40 cursor-pointer",
      wordToolbar && "w-auto px-1.5 text-[13px] text-fg",
      active && "bg-surface-strong text-fg",
    );

  const bulletList = (
    <SimpleTooltip label="Bullet list">
      <button
        type="button"
        aria-label="Bullet list"
        aria-pressed={editor?.isActive("bulletList") ?? false}
        disabled={sourceMode || !editor}
        onClick={() => editor?.chain().focus().toggleBulletList().run()}
        className={tbBtn(editor?.isActive("bulletList") ?? false)}
      >
        {wordToolbar ? "List" : <List className="size-3.5" aria-hidden />}
      </button>
    </SimpleTooltip>
  );

  return (
    <div className="overflow-hidden rounded-[var(--radius-sm)] border border-line-strong bg-bg focus-within:border-fg focus-within:ring-2 focus-within:ring-focus/20">
      <div
        role="toolbar"
        aria-label="Formatting"
        className="flex flex-wrap items-center gap-1 border-b border-line bg-surface px-2 py-1"
      >
        {(!wordToolbar || expanded) && <>
        <div className="w-32">
          <SimpleSelect
            ariaLabel="Text format"
            value={currentBlock}
            onValueChange={applyBlock}
            options={BLOCK_OPTIONS}
            disabled={sourceMode || !editor}
            className="h-7 border-transparent bg-transparent px-2 text-xs hover:bg-hover"
          />
        </div>
        <span className="mx-0.5 h-4 w-px bg-line" aria-hidden />
        </>}
        <SimpleTooltip label="Bold">
          <button
            type="button"
            aria-label="Bold"
            aria-pressed={editor?.isActive("bold") ?? false}
            disabled={sourceMode || !editor}
            onClick={() => editor?.chain().focus().toggleBold().run()}
            className={tbBtn(editor?.isActive("bold") ?? false)}
          >
            {wordToolbar ? <strong className="font-semibold">Bold</strong> : <Bold className="size-3.5" aria-hidden />}
          </button>
        </SimpleTooltip>
        <SimpleTooltip label="Italic">
          <button
            type="button"
            aria-label="Italic"
            aria-pressed={editor?.isActive("italic") ?? false}
            disabled={sourceMode || !editor}
            onClick={() => editor?.chain().focus().toggleItalic().run()}
            className={tbBtn(editor?.isActive("italic") ?? false)}
          >
            {wordToolbar ? <em>Italic</em> : <Italic className="size-3.5" aria-hidden />}
          </button>
        </SimpleTooltip>
        {(!wordToolbar || expanded) && <>
        <SimpleTooltip label="Underline">
          <button
            type="button"
            aria-label="Underline"
            aria-pressed={editor?.isActive("underline") ?? false}
            disabled={sourceMode || !editor}
            onClick={() => editor?.chain().focus().toggleUnderline().run()}
            className={tbBtn(editor?.isActive("underline") ?? false)}
          >
            <UnderlineIcon className="size-3.5" aria-hidden />
          </button>
        </SimpleTooltip>
        <span className="mx-0.5 h-4 w-px bg-line" aria-hidden />
        {!wordToolbar && bulletList}
        <SimpleTooltip label="Numbered list">
          <button
            type="button"
            aria-label="Numbered list"
            aria-pressed={editor?.isActive("orderedList") ?? false}
            disabled={sourceMode || !editor}
            onClick={() => editor?.chain().focus().toggleOrderedList().run()}
            className={tbBtn(editor?.isActive("orderedList") ?? false)}
          >
            <ListOrdered className="size-3.5" aria-hidden />
          </button>
        </SimpleTooltip>
        <span className="mx-0.5 h-4 w-px bg-line" aria-hidden />
        </>}
        <Popover
          open={linkOpen}
          onOpenChange={(next) => {
            setLinkOpen(next);
            if (next && editor) {
              setLinkUrl(String(editor.getAttributes("link").href ?? ""));
            }
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label="Insert link"
              aria-pressed={editor?.isActive("link") ?? false}
              disabled={sourceMode || !editor}
              className={tbBtn(editor?.isActive("link") ?? false)}
            >
              {wordToolbar ? "Link" : <Link2 className="size-3.5" aria-hidden />}
            </button>
          </PopoverTrigger>
          <PopoverContent className="w-72 space-y-2 p-2.5" align="start">
            <label className="block text-xs font-medium text-fg">
              Link URL
              <Input
                value={linkUrl}
                onChange={(e) => setLinkUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    applyLink();
                  }
                }}
                placeholder="https://example.com"
                className="mt-1"
              />
            </label>
            <div className="flex justify-end gap-1.5">
              {editor?.isActive("link") && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    editor.chain().focus().unsetLink().run();
                    setLinkOpen(false);
                  }}
                >
                  Remove
                </Button>
              )}
              <Button type="button" size="sm" onClick={applyLink}>
                Apply
              </Button>
            </div>
          </PopoverContent>
        </Popover>
        {wordToolbar && bulletList}
        {(!wordToolbar || expanded) && <SimpleTooltip label="Clear formatting">
          <button
            type="button"
            aria-label="Clear formatting"
            disabled={sourceMode || !editor}
            onClick={() => editor?.chain().focus().unsetAllMarks().clearNodes().run()}
            className={tbBtn(false)}
          >
            <RemoveFormatting className="size-3.5" aria-hidden />
          </button>
        </SimpleTooltip>}
        {wordToolbar && <button type="button" aria-label="Additional formatting" aria-expanded={expanded}
          className={tbBtn(expanded)} onClick={() => setExpanded(!expanded)}>…</button>}
        <span className="ml-auto" />
        <SimpleTooltip label={sourceMode ? "Show rich editor" : "Show HTML"}>
          <button
            type="button"
            aria-label={sourceMode ? "Show rich editor" : "Show HTML"}
            aria-pressed={sourceMode}
            onClick={() => {
              if (sourceMode && editor) {
                editor.commands.setContent(value || "", { emitUpdate: false });
              }
              setSourceMode((s) => !s);
            }}
            className={cn(tbBtn(sourceMode), wordToolbar && !sourceMode && "text-muted")}
          >
            {wordToolbar ? "HTML" : <Code2 className="size-3.5" aria-hidden />}
          </button>
        </SimpleTooltip>
      </div>
      {sourceMode ? (
        <>
          <Textarea
            id={id}
            aria-label={`${ariaLabel} HTML`}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            rows={7}
            placeholder={placeholder}
            className="rounded-none border-0 font-mono text-xs focus-visible:ring-0"
          />
          {preserveSource && <p className="px-3 pb-2 text-xs text-muted">Editing in visual mode can change custom HTML.</p>}
        </>
      ) : (
        <div className="relative">
          {(!value || value === "<p></p>") && (
            <span className="pointer-events-none absolute left-3 top-2.5 text-[13px] text-dim">{placeholder}</span>
          )}
          <EditorContent editor={editor} />
        </div>
      )}
    </div>
  );
}
