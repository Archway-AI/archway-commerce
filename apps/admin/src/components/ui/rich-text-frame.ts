export type RichTextEditorProps = {
  id?: string | undefined;
  value: string;
  onChange: (html: string, empty?: boolean) => void;
  placeholder?: string | undefined;
  ariaLabel?: string | undefined;
  preserveSource?: boolean;
};

export const EDITOR_FRAME =
  "overflow-hidden rounded-[var(--radius-sm)] border border-line-strong bg-bg focus-within:border-fg focus-within:ring-2 focus-within:ring-focus/20";
