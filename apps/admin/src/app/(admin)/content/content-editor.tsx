"use client";

import { DialogFooter } from "@archwayai/ui/ui";
import { RichTextEditor } from "@/components/ui/rich-text-editor.tsx";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu.tsx";
import { fromPublishDateInput } from "@/lib/collection-save.ts";
import { Checkbox as SharedCheckbox, Input as SharedInput } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronDown, X } from "lucide-react";
import { callAdminApi } from "@/components/governed-notice.tsx";
import { CONTENT_AREAS, contentWriteError, sectionChoice, type ContentArea, type ContentRecord, type SectionChoice, type SectionDefinition, type SectionReferences } from "@/lib/cms.ts";

import { ReferencePicker } from "./reference-picker.tsx";
import { SectionEditor } from "./section-editor.tsx";
import { SelectField } from "@archwayai/ui/ui";
import { LeaveGuard, SaveBar } from "@/components/save-bar.tsx";
import { FramePage, TitleSlot } from "../../../components/frame-page.tsx";

type ContentDraft = {
  title: string; handle: string; visibility: string; publishDate: string; redirect: boolean;
  seoTitle: string; description: string; body: string; blogId: string; summary: string;
  tags: string; author: string; imageUrl: string; imageAlt: string; template: string;
};

export function contentChanges(d: ContentDraft, saved: ContentDraft | null, area: ContentArea, publishDate?: string) {
  const changed = (key: keyof ContentDraft) => !saved || saved[key] !== d[key];
  // Editorial updates accept only a date string. isPublished alone clears their schedule.
  const clearPageDate = (area === "pages" || area === "landing-pages") && saved?.visibility === "Scheduled";
  const address = changed("handle") || (area === "blog-posts" && changed("blogId"));
  return {
    ...(changed("title") && { title: d.title.trim() }),
    ...(changed("handle") && d.handle && { handle: d.handle.trim() }),
    ...(saved && address && { redirectNewHandle: d.redirect }),
    ...(changed("visibility") || (d.visibility === "Scheduled" && changed("publishDate"))
      ? { isPublished: d.visibility !== "Draft", ...(publishDate ? { publishDate } : clearPageDate ? { publishDate: null } : {}) } : {}),
    ...((changed("seoTitle") || changed("description")) && { seo: {
      ...(changed("seoTitle") && { title: d.seoTitle }),
      ...(changed("description") && { description: d.description }),
    } }),
    ...(area !== "blogs" && changed("body") && { body: d.body }),
    ...(area === "blog-posts" && {
      ...(changed("blogId") && { blogId: d.blogId }),
      ...(changed("summary") && { summary: d.summary }),
      ...(changed("tags") && { tags: d.tags.split(",").map(tag => tag.trim()).filter(Boolean) }),
      ...(changed("author") && (d.author.trim() || saved) && { author: d.author.trim() ? { name: d.author.trim() } : null }),
      ...((changed("imageUrl") || changed("imageAlt")) && { image: d.imageUrl ? { url: d.imageUrl, altText: d.imageAlt } : null }),
    }),
    ...(area === "pages" && changed("template") && { templateSuffix: d.template || null }),
    ...(area === "landing-pages" && !saved && { templateSuffix: "landing" }),
  };
}

type Props = {
  now: number; area: ContentArea; previous: string | null; next: string | null; initial: ContentRecord | null; blogs: { id: string; title: string }[];
  choices: SectionChoice[]; order: string[]; definitions: SectionDefinition[]; references: SectionReferences;
};
type Notice = { kind: "error" | "conflict" | "ok" | "pending"; text: string };
type Preview = { title: string; body?: string; articles?: { title: string; handle: string }[]; sections?: { type: string; handle: string; fields: Record<string, string> }[] };

function Field({ title, children }: { title: string; children: ReactNode }) {
  return <label className="cms-field"><span>{title}</span>{children}</label>;
}

export function ContentEditor({ area, initial, blogs, choices: initialChoices, order, definitions, references: initialReferences, previous, next, now }: Props) {
  const form = useRef<HTMLFormElement>(null);
  const router = useRouter();
  const isPost = area === "blog-posts";
  const isBlog = area === "blogs";
  const isLanding = area === "landing-pages";
  const { title: listTitle, singular, resource } = CONTENT_AREAS[area];
  const base = `/content/${area}`;
  const [version, setVersion] = useState(initial?.version ?? 0);
  const schedule = !!initial?.publishedAt && Date.parse(initial.publishedAt) > now;
  const defaults = {
    title: initial?.title ?? "", body: initial?.body ?? "", handle: initial?.handle ?? "",
    summary: initial?.summary ?? "", author: initial?.author?.name ?? "", tags: initial?.tags?.join(", ") ?? "",
    imageUrl: initial?.image?.url ?? "", imageAlt: initial?.image?.altText ?? "",
    blogId: initial?.blog?.id ?? blogs[0]?.id ?? "", template: initial?.templateSuffix ?? "",
    seoTitle: initial?.seo?.title ?? "", description: initial?.seo?.description ?? "",
    visibility: schedule ? "Scheduled" : (initial?.isPublished ?? initial?.published) ? "Published" : "Draft",
    publishDate: schedule && initial?.publishedAt ? new Date(initial.publishedAt).toISOString().slice(0, 16) : "", redirect: true,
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
  const [showVisibility, setShowVisibility] = useState(false);
  const [showImage, setShowImage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [redirectTo, setRedirectTo] = useState("");
  const removeDialog = useRef<HTMLDialogElement>(null);
  const set = <K extends keyof typeof draft>(key: K, value: typeof draft[K]) => setDraft(prev => ({ ...prev, [key]: value }));
  const detailsChanged = Object.keys(contentChanges(draft, defaults, area)).length > 0;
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
    const submitter = (e.nativeEvent as SubmitEvent).submitter;
    const publishing = submitter?.getAttribute("name") === "publish";
    const submitted = publishing ? { ...draft, visibility: "Published" } : draft;
    const publishDate = submitted.visibility === "Scheduled" ? fromPublishDateInput(submitted.publishDate) : undefined;
    if (submitted.visibility === "Scheduled" && !publishDate) {
      setNotice({ kind: "error", text: "Enter a valid UTC date and time as YYYY-MM-DD HH:MM." });
      return;
    }
    if (busy || (!dirty && !publishing) || !draft.title.trim() || (isPost && !draft.blogId)) return;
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
      if (!initial || detailsChanged || publishing) {
        const path = initial ? `/${resource}/${initial.id}?expectedVersion=${revision}` : `/${resource}`;
        const result = await callAdminApi(path, {
          method: initial ? "PATCH" : "POST",
          body: contentChanges(submitted, initial ? defaults : null, area, publishDate ?? undefined),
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
      if (detailsChanged || publishing) router.refresh();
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


  const action = `cm.${isPost ? "article" : isBlog ? "blog" : "page"}.${initial ? "update" : "create"}`;
  const compactDraft = !showVisibility && draft.visibility === "Draft" && defaults.visibility === "Draft" &&
    (isPost || (!initial && area === "pages"));
  const showPublish = !!initial && (isLanding || isPost) && defaults.visibility === "Draft" && draft.visibility === "Draft";
  return <div className="cms"><FramePage title={initial?.title || (area === "pages" ? "New page" : `Add ${singular}`)} back={{ label: area === "pages" && initial ? "Content" : listTitle, href: base }} />
    <TitleSlot>
      {initial ? <>
        <button className="cms-button" disabled={busy || dirty} onClick={showPreview}>Preview</button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild><button type="button" className="cms-button">More <ChevronDown size={14} /></button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {previous && <DropdownMenuItem disabled={dirty} onSelect={() => router.push(base + "/" + previous)}>Previous {singular}</DropdownMenuItem>}
            {next && <DropdownMenuItem disabled={dirty} onSelect={() => router.push(base + "/" + next)}>Next {singular}</DropdownMenuItem>}
            {isPost && !showImage && !draft.imageUrl && !draft.imageAlt && <DropdownMenuItem onSelect={() => setShowImage(true)}>Featured image</DropdownMenuItem>}
            {isLanding && <DropdownMenuItem onSelect={() => setEditingSection("new")}>Create section</DropdownMenuItem>}
            <DropdownMenuItem destructive disabled={busy} onSelect={() => removeDialog.current?.showModal()}>Delete {singular}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </> : <Link className="cms-button" href={base}>Cancel</Link>}
    </TitleSlot>
    {notice && <div role={notice.kind === "error" || notice.kind === "conflict" ? "alert" : "status"} className={`banner mb-4 ${notice.kind === "ok" ? "banner-ok" : notice.kind === "pending" ? "banner-warn" : "banner-err"}`}>{notice.text}
      {notice.kind === "conflict" && <button className="ml-2 underline" onClick={() => window.location.reload()}>Reload</button>}</div>}
    {preview && <section className="cms-card cms-panel mb-4" aria-label="Saved content preview"><div className="flex justify-between"><h2>Saved preview</h2><button onClick={() => setPreview(null)} aria-label="Close preview"><X size={16}/></button></div>
      <h3 className="font-medium">{preview.title}</h3><p className="whitespace-pre-wrap">{new DOMParser().parseFromString(preview.body ?? "", "text/html").body.textContent}</p>
      {preview.articles && <div><h3 className="font-semibold">Blog posts</h3>{preview.articles.length ? <ul className="list-inside list-disc">{preview.articles.map(post => <li key={post.handle}>{post.title}</li>)}</ul> : <p>No published posts yet.</p>}</div>}
      {preview.sections?.map(section => <div key={section.handle}><strong>{section.fields.heading || section.handle}</strong><p>{section.fields.subheading}</p></div>)}
    </section>}
    {showPublish ? <>
      <LeaveGuard dirty={dirty} />
      <TitleSlot>
        {dirty && <button type="button" className="cms-button" disabled={busy}
          onClick={() => { setDraft(defaults); setSectionIds(savedOrder); setNotice(null); }}>Discard</button>}
        <button className="cms-button" form="content-edit" type="submit" data-archway-action={action} disabled={busy || !dirty}>Save draft</button>
        <button className="cms-primary" form="content-edit" type="submit" name="publish" data-archway-action={action}
          disabled={busy || !draft.title.trim() || !draft.handle.trim() || (isPost && !draft.blogId)}>Publish</button>
      </TitleSlot>
    </> : <SaveBar alwaysVisible dirty={dirty} saving={busy} disabled={!draft.title.trim() || (isPost && !draft.blogId) || (!!initial && !draft.handle.trim())}
      action={`cm.${isPost ? "article" : isBlog ? "blog" : "page"}.${initial ? "update" : "create"}`}
      saveLabel={draft.visibility === "Published" && defaults.visibility !== "Published" ? "Publish" : draft.visibility === "Draft" ? defaults.visibility === "Published" ? "Unpublish" : "Save draft" : "Save"}
      onSave={() => form.current?.requestSubmit()}
      onDiscard={() => { setDraft(defaults); setSectionIds(savedOrder); setNotice(null); }} />}
    <form id="content-edit" ref={form} onSubmit={save}>
      <button hidden type="submit" disabled={!dirty || busy}>Save</button>
      <fieldset disabled={busy} className="grid min-w-0 gap-4 [&_.cms-panel>h2]:-mx-4 [&_.cms-panel>h2]:-mt-4 [&_.cms-panel>h2]:border-b [&_.cms-panel>h2]:border-line [&_.cms-panel>h2]:px-4 [&_.cms-panel>h2]:py-3 [&_.cms-panel>h2]:font-medium! lg:grid-cols-[minmax(0,2fr)_minmax(15rem,1fr)]">
        <div className="min-w-0 space-y-4"><section className="cms-card cms-panel">
          <h2>{isBlog ? "Blog" : isPost ? "Post" : "Page"}</h2>
          <Field title="Title"><input required maxLength={255} value={draft.title} onChange={e => set("title", e.target.value)} /></Field>
          {!isBlog && <div><p className="mb-1 text-[13px] font-medium">Content</p>
            <div inert={busy}>
              <RichTextEditor id="cms-body" ariaLabel="Content" placeholder="Write content…" wordToolbar preserveSource
                value={draft.body} onChange={html => set("body", html)} />
            </div>
          </div>}
          {isPost && <Field title="Excerpt"><textarea rows={3} value={draft.summary} onChange={e => set("summary", e.target.value)} /></Field>}
        </section>
        {isLanding && <section className="cms-card cms-panel"><div className="-mx-4 -mt-4 flex items-center justify-between gap-2 border-b border-line px-4 py-3"><h2 className="font-medium!">Sections</h2>{initial && <ReferencePicker kind="sections" label="Add section" excluded={sectionIds} onPick={(item, labels) => {
              if (!item.section) return;
              const choice = sectionChoice(item.section, definitions);
              setChoices(current => [...current.filter(s => s.gid !== choice.gid), choice]);
              setSectionIds(current => [...current, choice.gid]);
              if (labels) rememberReferences(labels);
            }} />}</div>
          {!initial ? <p className="text-muted">Save this draft to add sections.</p> : <>
            <p className="text-sm text-muted">Save this page to apply the section order. Editing a section updates every page that uses it.</p>
            <ol className="divide-y divide-line">{sectionIds.map((gid, i) => {
              const section = byGid.get(gid);
              return <li key={gid} className="flex items-center gap-2 py-2"><span className="min-w-0 flex-1"><strong>{section?.title ?? "Section"}</strong><small className="block text-muted">{section?.type}{!section?.published && " · Draft"}</small></span>
                <button type="button" disabled={!section} className="cms-button" onClick={() => section && setEditingSection(section)}>Edit</button>
                <button type="button" aria-label={`Move ${section?.title} up`} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={16}/></button>
                <button type="button" aria-label={`Move ${section?.title} down`} disabled={i === sectionIds.length - 1} onClick={() => move(i, 1)}><ArrowDown size={16}/></button>
                <button type="button" className="text-[13px] font-medium text-muted" aria-label={`Remove ${section?.title}`} onClick={() => setSectionIds(sectionIds.filter(id => id !== gid))}>Remove</button></li>;
            })}</ol>
          </>}
        </section>}
        <section className="cms-card cms-panel"><h2>Search engine listing</h2>
          <Field title="Page title"><input value={draft.seoTitle} onChange={e => set("seoTitle", e.target.value)} /></Field>
          <Field title="Meta description"><textarea rows={3} value={draft.description} onChange={e => set("description", e.target.value)} /></Field>
          <Field title="Web address"><input required={!!initial} value={draft.handle} onChange={e => set("handle", e.target.value)} /></Field>
          {initial && <label><SharedCheckbox checked={draft.redirect}
            disabled={initial.handle === draft.handle && (!isPost || defaults.blogId === draft.blogId)}
            onCheckedChange={selectedValue => set("redirect", selectedValue === true)} /> Create a redirect from the previous address. If unchecked, changing the address adds no redirect.</label>}
        </section></div>
        <aside className="space-y-4">
          {isPost && <section className="cms-card cms-panel"><h2>Blog</h2><Field title="Blog"><SelectField aria-label="Blog" value={draft.blogId} onValueChange={v => set("blogId", v)} options={blogs.map(b => ({ value: b.id, label: b.title }))} /></Field>
            {!blogs.length && <Link href="/content/blogs/new" className="underline">Create a blog</Link>}
            <Field title="Author"><input value={draft.author} onChange={e => set("author", e.target.value)} /></Field>
            <Field title="Tags"><input value={draft.tags} placeholder="Separate tags with commas" onChange={e => set("tags", e.target.value)} /></Field></section>
}
          <section className="cms-card cms-panel"><h2>Visibility</h2>
          {compactDraft ? (
            <button type="button" aria-label="Change visibility" onClick={() => setShowVisibility(true)} className="flex items-center gap-2">
              <span className="size-1.5 rounded-full bg-muted" />Draft
            </button>
          ) : <>
          <fieldset className="grid gap-2" disabled={isLanding && !initial}>
            <legend className="sr-only">Visibility</legend>
            {["Published", "Draft", "Scheduled"].map(value =>
              <label key={value} className="flex items-start gap-2">
                <input type="radio" className="mt-1 accent-fg" name="visibility"
                  checked={draft.visibility === value}
                  onChange={() => set("visibility", value)} />
                <span>{value}
                  {value === "Published" && defaults.visibility === "Published" && initial?.publishedAt &&
                    <span className="block text-xs text-muted">Since {new Date(initial.publishedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}</span>}
                </span>
              </label>)}
            <Field title="Publish at"><SharedInput placeholder="Now" required={draft.visibility === "Scheduled"}
              value={draft.visibility === "Scheduled" ? draft.publishDate : ""}
              onChange={event => {
                const publishDate = event.target.value;
                setDraft(current => ({ ...current, publishDate, visibility: "Scheduled" }));
              }} /></Field>
            <p className="text-xs text-muted">Time is in UTC. YYYY-MM-DD HH:MM</p>
          </fieldset>
          {(draft.visibility !== "Published" || defaults.visibility !== "Published") && <p className="text-sm text-muted">{draft.visibility === "Published" ? "Shoppers see the saved content as soon as the change applies." : draft.visibility === "Draft" ? "When applied, this is hidden from shoppers." : "Hidden until the publication time above."}</p>}
          </>}</section>
          {isPost && (!initial || showImage || draft.imageUrl || draft.imageAlt) && <section className="cms-card cms-panel"><h2>Featured image</h2><Field title="Image URL"><input type="url" value={draft.imageUrl} onChange={e => set("imageUrl", e.target.value)} /></Field>
              <Field title="Alt text"><input value={draft.imageAlt} onChange={e => set("imageAlt", e.target.value)} /></Field></section>}
          {isLanding && <section className="cms-card cms-panel"><h2>Theme template</h2><Field title="Template"><span className="text-sm font-normal">Landing page</span></Field></section>}
          {area === "pages" && <section className="cms-card cms-panel"><h2>Theme template</h2><Field title="Template"><input list="page-templates" placeholder="Default page" value={draft.template} onChange={e => set("template", e.target.value)} /><datalist id="page-templates">{initial?.templateSuffix && <option value={initial.templateSuffix} />}</datalist></Field></section>}
        </aside>
      </fieldset>
    </form>
    {editingSection && <SectionEditor initial={editingSection === "new" ? null : editingSection} definitions={definitions} references={references} onReference={(kind, item) => rememberReferences({ [kind]: [item] })}
      onClose={() => setEditingSection(null)} onSave={item => {
        setChoices(current => [...current.filter(x => x.id !== item.id), item]);
        if (editingSection === "new") setSectionIds(current => [...current, item.gid]);
        setEditingSection(null);
      }} />}
    <dialog ref={removeDialog} className="cms-dialog"><h2>Delete {singular}?</h2><p>“{initial?.title}” will be removed from the store when applied. Without a destination no redirect is added.</p>
      <Field title="Redirect visitors to (optional)"><input placeholder="/pages/about" value={redirectTo} onChange={e => setRedirectTo(e.target.value)} /></Field>
      <DialogFooter className="[--aui-dialog-pad:1rem]"><button className="cms-button" disabled={busy} onClick={() => removeDialog.current?.close()}>Cancel</button><button className="cms-button text-danger" disabled={busy} onClick={remove}>Delete {singular}</button></DialogFooter>
    </dialog>
  </div>;
}
