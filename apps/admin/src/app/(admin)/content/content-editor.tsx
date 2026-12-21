"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, ChevronLeft, ChevronRight, Bold, Italic, X } from "lucide-react";
import { callAdminApi } from "@/components/governed-notice.tsx";
import { CONTENT_AREAS, contentWriteError, sectionChoice, type ContentArea, type ContentRecord, type SectionChoice, type SectionDefinition, type SectionReferences } from "@/lib/cms.ts";

import { ReferencePicker } from "./reference-picker.tsx";
import { SectionEditor } from "./section-editor.tsx";
import { NativeSelect } from "../../../components/ui/native-select.tsx";

type Props = {
  area: ContentArea; previous: string | null; next: string | null; initial: ContentRecord | null; blogs: { id: string; title: string }[];
  choices: SectionChoice[]; order: string[]; definitions: SectionDefinition[]; references: SectionReferences;
};
type Notice = { kind: "error" | "conflict" | "ok" | "pending"; text: string };
type Preview = { title: string; body?: string; articles?: { title: string; handle: string }[]; sections?: { type: string; handle: string; fields: Record<string, string> }[] };

function Field({ title, children }: { title: string; children: ReactNode }) {
  return <label className="cms-field"><span>{title}</span>{children}</label>;
}

export function ContentEditor({ area, initial, blogs, choices: initialChoices, order, definitions, references: initialReferences, previous, next }: Props) {
  const router = useRouter();
  const isPost = area === "blog-posts";
  const isBlog = area === "blogs";
  const isLanding = area === "landing-pages";
  const { title: listTitle, singular, resource } = CONTENT_AREAS[area];
  const base = `/content/${area}`;
  const [version, setVersion] = useState(initial?.version ?? 0);
  const schedule = !!initial?.publishedAt && !initial.isPublished;
  const defaults = {
    title: initial?.title ?? "", body: initial?.body ?? "", handle: initial?.handle ?? "",
    summary: initial?.summary ?? "", author: initial?.author?.name ?? "", tags: initial?.tags?.join(", ") ?? "",
    imageUrl: initial?.image?.url ?? "", imageAlt: initial?.image?.altText ?? "",
    blogId: initial?.blog?.id ?? blogs[0]?.id ?? "", template: initial?.templateSuffix ?? "",
    seoTitle: initial?.seo?.title ?? "", description: initial?.seo?.description ?? "",
    visibility: schedule ? "Scheduled" : initial?.isPublished ? "Published" : "Draft",
    publishDate: initial?.publishedAt ? new Date(initial.publishedAt).toISOString().slice(0, 16) : "", redirect: true,
  };
  const [draft, setDraft] = useState(defaults);
  const [savedOrder, setSavedOrder] = useState(order);
  const [sectionIds, setSectionIds] = useState(order);
  const [choices, setChoices] = useState(initialChoices);
  const [editingSection, setEditingSection] = useState<"new" | SectionChoice | null>(null);
  const [references, setReferences] = useState(initialReferences);
  function rememberReferences(additions: Partial<SectionReferences>) {
    setReferences(current => {
      const merged = { ...current };
      for (const kind of Object.keys(additions) as (keyof SectionReferences)[]) {
        merged[kind] = Array.from(new Map([...current[kind], ...additions[kind]!].map(item => [item.gid, item])).values());
      }
      return merged;
    });
  }
  const [notice, setNotice] = useState<Notice | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [redirectTo, setRedirectTo] = useState("");
  const removeDialog = useRef<HTMLDialogElement>(null);
  const bodyInput = useRef<HTMLTextAreaElement>(null);
  const set = <K extends keyof typeof draft>(key: K, value: typeof draft[K]) => setDraft(prev => ({ ...prev, [key]: value }));
  const detailsChanged = JSON.stringify(draft) !== JSON.stringify(defaults);
  const orderChanged = JSON.stringify(savedOrder) !== JSON.stringify(sectionIds);
  const dirty = detailsChanged || orderChanged;
  const byGid = new Map(choices.map(s => [s.gid, s]));

  function report(result: Awaited<ReturnType<typeof callAdminApi<Record<string, unknown>>>>) {
    if (result.pending) setNotice({ kind: "pending", text: "Needs approval from an owner." });
    else if (!result.ok) setNotice(contentWriteError(result.status, result.error, result.data?.userErrors));
    return result.ok && !result.pending;
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setNotice(null);
    setBusy(true);
    try {
      let revision = version;
      if (isLanding && initial && orderChanged) {
        const result = await callAdminApi(`/landing-pages/${initial.id}/sections`, { method: "PUT", body: { sections: sectionIds, expectedVersion: revision } });
        if (!report(result)) return;
        revision = Number(result.data?.version);
        setVersion(revision);
        setSavedOrder(sectionIds);
      }
      if (!initial || detailsChanged) {
        const publishDate = draft.visibility === "Scheduled" ? new Date(draft.publishDate + "Z").toISOString() : undefined;
        const path = initial ? `/${resource}/${initial.id}?expectedVersion=${revision}` : `/${resource}`;
        const result = await callAdminApi(path, {
          method: initial ? "PATCH" : "POST",
          body: {
            title: draft.title.trim(), ...(draft.handle ? { handle: draft.handle.trim() } : {}),
            ...(initial ? { redirectNewHandle: draft.redirect } : {}),
            seo: { title: draft.seoTitle, description: draft.description },
            ...(!initial || draft.visibility !== defaults.visibility || draft.publishDate !== defaults.publishDate
              ? { isPublished: draft.visibility !== "Draft", ...(publishDate ? { publishDate } : {}) } : {}),
            ...(!isBlog ? { body: draft.body } : {}),
            ...(isPost ? {
              blogId: draft.blogId, summary: draft.summary, tags: draft.tags.split(",").map(tag => tag.trim()).filter(Boolean),
              ...(draft.author.trim() ? { author: { name: draft.author.trim() } } : initial?.author?.name ? { author: null } : {}),
              image: draft.imageUrl ? { url: draft.imageUrl, altText: draft.imageAlt } : null,
            } : {}),
            ...(!isPost && !isBlog ? { templateSuffix: isLanding ? "landing" : draft.template || null } : {}),
          },
        });
        if (!report(result)) return;
        if (!initial) {
          router.replace(`${base}/${result.data?.id}`);
          router.refresh();
          return;
        }
        setVersion(Number(result.data?.version));
      }
      setNotice({ kind: "ok", text: "Changes saved." });
      if (detailsChanged) router.refresh();
    } catch { setNotice({ kind: "error", text: "Could not save this change. Reload to check its status." }); }
    finally { setBusy(false); }
  }

  async function remove() {
    if (!initial || busy) return;
    setBusy(true);
    try {
      const result = await callAdminApi(`/${resource}/${initial.id}`, {
        method: "DELETE", body: { expectedVersion: version, ...(redirectTo ? { redirectTo } : {}) },
      });
      if (report(result)) { router.replace(base); router.refresh(); }
    } catch { setNotice({ kind: "error", text: "Could not delete this item. Try again." }); }
    finally { removeDialog.current?.close(); setBusy(false); }
  }

  async function showPreview() {
    if (!initial || busy) return;
    setBusy(true);
    try {
      const response = await fetch("/api/content-preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: isPost ? "article" : isBlog ? "blog" : "page", id: initial.id }) });
      if (!response.ok) throw new Error();
      setPreview(await response.json() as Preview);
    } catch { setNotice({ kind: "error", text: "Could not open the preview. Try again." }); }
    finally { setBusy(false); }
  }

  function move(index: number, step: number) {
    const next = [...sectionIds];
    const [current] = next.splice(index, 1);
    if (current) next.splice(index + step, 0, current);
    setSectionIds(next);
  }

  function format(tag: string) {
    const input = bodyInput.current;
    if (!input) return;
    const start = input.selectionStart, end = input.selectionEnd;
    set("body", draft.body.slice(0, start) + `<${tag}>` + draft.body.slice(start, end) + `</${tag}>` + draft.body.slice(end));
    requestAnimationFrame(() => { input.focus(); input.setSelectionRange(start + tag.length + 2, end + tag.length + 2); });
  }

  return <div className="cms"><header className="cms-header"><div className="min-w-0">
    <Link className="mb-2 flex items-center gap-1 text-sm text-muted" href={base}><ArrowLeft size={16}/>{listTitle}</Link>
    <h1>{initial?.title || `Add ${singular}`}</h1></div>
    {initial && <div className="flex gap-2"><button className="cms-button" disabled={busy || dirty} onClick={showPreview}>Preview</button>
      <details className="relative"><summary className="cms-button cursor-pointer">More actions</summary><div className="cms-menu"><button className="text-danger" onClick={() => removeDialog.current?.showModal()}>Delete {singular}</button></div></details>
      <div aria-label="Adjacent items" className="flex items-center">{[{ id: previous, label: "Previous", icon: ChevronLeft }, { id: next, label: "Next", icon: ChevronRight }].map(({ id, label, icon: Icon }) =>
        id && !dirty ? <Link key={label} className="cms-button" aria-label={label + " " + singular} href={base + "/" + id}><Icon size={16}/></Link>
          : <button key={label} disabled className="cms-button" aria-label={label + " " + singular}><Icon size={16}/></button>)}</div></div>}
  </header>
    {notice && <div role={notice.kind === "error" || notice.kind === "conflict" ? "alert" : "status"} className={`banner mb-4 ${notice.kind === "ok" ? "banner-ok" : notice.kind === "pending" ? "banner-warn" : "banner-err"}`}>{notice.text}
      {notice.kind === "conflict" && <button className="ml-2 underline" onClick={() => window.location.reload()}>Reload</button>}</div>}
    {preview && <section className="cms-card cms-panel mb-4" aria-label="Saved content preview"><div className="flex justify-between"><h2>Preview</h2><button onClick={() => setPreview(null)} aria-label="Close preview"><X size={16}/></button></div>
      <h3 className="font-medium">{preview.title}</h3><p className="whitespace-pre-wrap">{new DOMParser().parseFromString(preview.body ?? "", "text/html").body.textContent}</p>
      {preview.articles && <div><h3 className="font-semibold">Blog posts</h3>{preview.articles.length ? <ul className="list-inside list-disc">{preview.articles.map(post => <li key={post.handle}>{post.title}</li>)}</ul> : <p>No published posts yet.</p>}</div>}
      {preview.sections?.map(section => <div key={section.handle}><strong>{section.fields.heading || section.handle}</strong><p>{section.fields.subheading}</p></div>)}
    </section>}
    <form onSubmit={save}>
      {(dirty || !initial) && <div className="cms-save"><strong>{dirty ? "Unsaved changes" : `New ${singular}`}</strong><div className="flex gap-2">
        <button type="button" className="cms-button" disabled={busy} onClick={() => { if (!initial) router.push(base); else { setDraft(defaults); setSectionIds(savedOrder); setNotice(null); } }}>Discard</button>
        <button className="cms-primary" disabled={busy || !draft.title.trim() || (isPost && !draft.blogId)}>{busy ? "Saving…" : "Save"}</button></div></div>}
      <fieldset disabled={busy} className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(15rem,1fr)]">
        <div className="min-w-0 space-y-4"><section className="cms-card cms-panel">
          <Field title="Title"><input required maxLength={255} value={draft.title} onChange={e => set("title", e.target.value)} /></Field>
          {!isBlog && <div><label htmlFor="cms-body" className="font-medium">Content</label><div className="cms-format">
            <button type="button" aria-label="Bold" onClick={() => format("strong")}><Bold size={16}/></button>
            <button type="button" aria-label="Italic" onClick={() => format("em")}><Italic size={16}/></button><span className="ml-auto text-xs text-muted">HTML</span></div>
            <textarea ref={bodyInput} id="cms-body" className="cms-input" rows={8} value={draft.body} onChange={e => set("body", e.target.value)} /></div>}
        </section>
        {isPost && <section className="cms-card cms-panel"><Field title="Excerpt"><textarea rows={3} value={draft.summary} onChange={e => set("summary", e.target.value)} /></Field></section>}
        {isLanding && <section className="cms-card cms-panel"><h2>Sections</h2>
          {!initial ? <p className="text-muted">Save this draft to add sections.</p> : <>
            <ol className="divide-y divide-line">{sectionIds.map((gid, i) => {
              const section = byGid.get(gid);
              return <li key={gid} className="flex items-center gap-2 py-2"><span className="min-w-0 flex-1"><strong>{section?.title ?? "Section"}</strong><small className="block text-muted">{section?.type}{!section?.published && " · Draft"}</small></span>
                <button type="button" disabled={!section} className="text-xs underline" onClick={() => section && setEditingSection(section)}>Edit</button>
                <button type="button" aria-label={`Move ${section?.title} up`} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={16}/></button>
                <button type="button" aria-label={`Move ${section?.title} down`} disabled={i === sectionIds.length - 1} onClick={() => move(i, 1)}><ArrowDown size={16}/></button>
                <button type="button" aria-label={`Remove ${section?.title}`} onClick={() => setSectionIds(sectionIds.filter(id => id !== gid))}><X size={16}/></button></li>;
            })}</ol>
            <ReferencePicker kind="sections" label="Add section" excluded={sectionIds} onPick={(item, labels) => {
              if (!item.section) return;
              const choice = sectionChoice(item.section, definitions);
              setChoices(current => [...current.filter(s => s.gid !== choice.gid), choice]);
              setSectionIds(current => [...current, choice.gid]);
              if (labels) rememberReferences(labels);
            }} />
            <button type="button" className="cms-button" onClick={() => setEditingSection("new")}>Create section</button>
          </>}
        </section>}
        <details className="cms-card cms-panel"><summary className="cursor-pointer font-semibold">Search engine listing</summary>
          <Field title="Page title"><input value={draft.seoTitle} onChange={e => set("seoTitle", e.target.value)} /></Field>
          <Field title="Meta description"><textarea rows={3} value={draft.description} onChange={e => set("description", e.target.value)} /></Field>
          <Field title="URL handle"><input value={draft.handle} onChange={e => set("handle", e.target.value)} /></Field>
          {initial && initial.handle !== draft.handle && <label><input type="checkbox" checked={draft.redirect} onChange={e => set("redirect", e.target.checked)} /> Create a redirect from the previous URL</label>}
        </details></div>
        <aside className="space-y-4"><section className="cms-card cms-panel"><Field title="Visibility"><NativeSelect aria-label="Visibility" value={draft.visibility} disabled={isLanding && !initial} onChange={e => set("visibility", e.target.value)}>
          <option>Draft</option><option>Published</option>{(isPost || isBlog) && <option>Scheduled</option>}</NativeSelect></Field>
          {draft.visibility === "Scheduled" && <Field title="Publish at (UTC)"><input type="datetime-local" required value={draft.publishDate} onChange={e => set("publishDate", e.target.value)} /></Field>}</section>
          {isPost && <><section className="cms-card cms-panel"><h2>Organization</h2><Field title="Blog"><NativeSelect aria-label="Blog" required value={draft.blogId} onChange={e => set("blogId", e.target.value)}>{blogs.map(b => <option key={b.id} value={b.id}>{b.title}</option>)}</NativeSelect></Field>
            {!blogs.length && <Link href="/content/blogs/new" className="underline">Create a blog</Link>}
            <Field title="Author"><input value={draft.author} onChange={e => set("author", e.target.value)} /></Field>
            <Field title="Tags"><input value={draft.tags} placeholder="Separate tags with commas" onChange={e => set("tags", e.target.value)} /></Field></section>
            <section className="cms-card cms-panel"><h2>Featured image</h2><Field title="Image URL"><input type="url" value={draft.imageUrl} onChange={e => set("imageUrl", e.target.value)} /></Field>
              <Field title="Alt text"><input value={draft.imageAlt} onChange={e => set("imageAlt", e.target.value)} /></Field></section></>}
          {area === "pages" && <section className="cms-card cms-panel"><Field title="Theme template"><input placeholder="Default page" value={draft.template} onChange={e => set("template", e.target.value)} /></Field></section>}
        </aside>
      </fieldset>
    </form>
    {editingSection && <SectionEditor initial={editingSection === "new" ? null : editingSection} definitions={definitions} references={references} onReference={(kind, item) => rememberReferences({ [kind]: [item] })}
      onClose={() => setEditingSection(null)} onSave={item => {
        setChoices(current => [...current.filter(x => x.id !== item.id), item]);
        if (editingSection === "new") setSectionIds(current => [...current, item.gid]);
        setEditingSection(null);
      }} />}
    <dialog ref={removeDialog} className="cms-dialog"><h2>Delete {singular}?</h2><p>“{initial?.title}” will be removed from the store.</p>
      <Field title="Redirect visitors to (optional)"><input placeholder="/pages/about" value={redirectTo} onChange={e => setRedirectTo(e.target.value)} /></Field>
      <div className="flex justify-end gap-2"><button className="cms-button" disabled={busy} onClick={() => removeDialog.current?.close()}>Cancel</button><button className="cms-button text-danger" disabled={busy} onClick={remove}>Delete {singular}</button></div>
    </dialog>
  </div>;
}
