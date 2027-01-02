"use client";

// The one way an admin panel sends a governed write. It owns what every panel got wrong on its own: the Idempotency-Key, the guard against a second send in
// the same browser task, and what the screen says when the answer is lost. See lib/action-outcome.ts for the model (done, refused, unknown) and
// lib/held-request.ts for where the key lives.
//
//   The key is minted here and handed to the call, so a caller cannot forget it or mint a fresh one per click.
//   An unknown outcome is a fact about the order, not about this form: the key is held outside the form (sessionStorage), per action (`keyPrefix`),
//   so a dialog closed and opened again, a reload and a sign-out and in all send the same request. It is let go only when the engine answers about
//   that request: done, or a refusal that names it. A held request waiting for an approver keeps its key too.
//   While an outcome is unknown the page is re-read, and only the same request can be sent again; a changed form waits.
//   A screen that opens and finds an unknown outcome says so (`watch`).
//   A held request that sending again can never settle has a way out, "Start over", which lets the hold go: when the engine itself refused it and has no
//   request under the key, when the request is with Base, when the request ended without proof of what happened (`RunSpec.judge`), when the earlier
//   details are gone from the screen, or when the screen can see the order has moved on so the request cannot be made as sent (`Watch.outcomeShown`).
//   A request that can still be made as sent has none: starting over would make a second.
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { ActionFeedback } from "./governed-notice.tsx";
import { classify, forgottenText, keyAfter, notSentOrStartOverText, notSentText, resumedText, staleText, unknownText, type Answer, type Outcome } from "../lib/action-outcome.ts";
import { isRedacted, memoryStore, sameFingerprint, sharedStore, useLockedHold, type DeadEnd, type Held } from "../lib/held-request.ts";

export type RunSpec = {
  /** Names the action on its record in the key (`ui-refund-<order>`) and is where its key is held; the hook adds a random part. One action, one prefix. */
  keyPrefix: string;
  /** The request's own shape: what makes it the same request. A different fingerprint while an outcome is unknown is not sent. */
  fingerprint?: string;
  /** "the refund", "the comment": completes "We could not confirm whether ___ went through". */
  subject: string;
  call: (key: string) => Promise<Answer>;
  /** What the screen says when it is done. `null`: nothing, the caller says it. */
  ok: string | null;
  /** What a stale record is called in "This ___ changed since you opened it." Default "page". */
  noun?: string;
  /** `false`: the caller shows the result itself; the hook still holds the key and re-reads the page. */
  feedback?: boolean;
  /** Re-read the page after a definite refusal too (a flow that must show what is now true). Done and unknown always re-read when `ok` is not null / always. */
  rereadOnRefusal?: boolean;
  /**
   * `false`: the key is held only as long as this hook lives (a comment, a note, a tag: a second one is a nuisance, not a second payment, and a merchant
   * who retypes the text must not be locked out by a try they cannot see). Default: held in sessionStorage.
   */
  durable?: boolean;
  /**
   * For a route whose answers prove less than `classify` reads into them: returns what this answer does prove.
   * `earlierTry`: a try of this action from before is still open, or waits for approval.
   */
  judge?: (answer: Answer, outcome: Outcome, earlierTry: boolean) => Outcome;
};

/** An action whose unknown outcome this screen reports when it opens: its key prefix, and what to call it ("the refund"). */
export type Watch = {
  keyPrefix: string;
  subject: string;
  /** The screen can see that the held request can no longer be made as it was sent (a refund larger than what is left): the merchant may start over. */
  outcomeShown?: (held: Held) => boolean;
};

export type RunResult = { outcome: Outcome; answer: Answer | null };

/** The answer of a call that threw, as `null`: the browser lost it. */
async function send(call: () => Promise<Answer>): Promise<Answer | null> {
  try {
    return await call();
  } catch {
    return null;
  }
}

export function useGovernedAction(watch: readonly Watch[] = []) {
  const router = useRouter();
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState(false);
  const own = useRef(memoryStore());
  // A second submit in the same browser task runs before React paints the busy state, so a ref, not state, is the guard.
  const sending = useRef(false);
  const unsettled = useLockedHold(watch.map((w) => w.keyPrefix));
  const resumed: ActionFeedback | null = unsettled ? { kind: "unknown", message: resumedText(watch[unsettled.index]!.subject, unsettled.held.startedAt) } : null;

  /** Shows a message of the caller's own (a form the page itself refuses) without sending anything. */
  const refuse = (message: string) => setFeedback({ kind: "error", message });

  async function run(spec: RunSpec): Promise<RunResult | null> {
    if (sending.current) return null;
    const fingerprint = spec.fingerprint ?? "";
    const store = spec.durable === false ? own.current : sharedStore;
    // One hold per action: another action of the same hook (Archive and Unarchive) has its own, and never borrows this one's key.
    const prior: Held | null = store.get(spec.keyPrefix);
    const matching = prior && sameFingerprint(prior.fingerprint, fingerprint);
    if (prior?.locked && !matching) {
      // The details of the earlier try are not on the screen any more (a sign-out took them out): the merchant cannot set the form back, so they may start over.
      if (isRedacted(prior.fingerprint)) {
        store.set(spec.keyPrefix, { ...prior, deadEnd: "forgotten" });
        const message = forgottenText(prior.startedAt);
        setFeedback({ kind: "unknown", message });
        return { outcome: { kind: "refused", message }, answer: null };
      }
      // A request that sending again can never settle offers the way out beside the refusal to send something else; any other is only "set the form back".
      const message = prior.deadEnd ? notSentOrStartOverText(prior.startedAt) : notSentText(prior.startedAt);
      setFeedback({ kind: prior.deadEnd ? "unknown" : "error", message });
      return { outcome: { kind: "refused", message }, answer: null };
    }
    sending.current = true;
    setBusy(true);
    setFeedback(null);
    const same = matching ? prior : null;
    const key = same?.key ?? `${spec.keyPrefix}-${crypto.randomUUID()}`;
    try {
      const answer = await send(() => spec.call(key));
      const read = classify(answer, same?.locked ? { requestId: same.requestId ?? null } : null);
      const outcome = answer && spec.judge ? spec.judge(answer, read, same !== null) : read;
      const requestId = answer?.requestId ?? same?.requestId;
      const found: DeadEnd | undefined = outcome.kind !== "unknown" ? undefined : outcome.why === "unnamed" || outcome.ended ? "refused" : outcome.why === "base" ? "base" : undefined;
      // An answer that names the request means the engine has it now (a late arrival got there): sending again settles it, so an earlier dead end no longer holds.
      const deadEnd = found ?? (answer?.requestId ? undefined : same?.deadEnd);
      store.set(spec.keyPrefix, keyAfter(outcome) === "keep"
        ? { key, fingerprint, locked: outcome.kind === "unknown", startedAt: same?.startedAt ?? Date.now(), ...(requestId ? { requestId } : {}), ...(deadEnd ? { deadEnd } : {}) }
        : null);
      const show = spec.feedback !== false;
      switch (outcome.kind) {
        case "done":
          if (show && spec.ok !== null) setFeedback({ kind: "ok", message: spec.ok });
          if (spec.ok !== null) router.refresh();
          break;
        case "pending":
          if (show) setFeedback({ kind: "pending", ...outcome.pending });
          break;
        case "stale":
          if (show) setFeedback({ kind: "stale", message: staleText(spec.noun ?? "page") });
          break;
        case "refused":
          if (show) setFeedback({ kind: "error", message: outcome.message });
          if (spec.rereadOnRefusal) router.refresh();
          break;
        case "unknown":
          if (show) setFeedback({ kind: "unknown", message: unknownText(spec.subject, outcome.why, outcome.detail) });
          // Whatever the engine did, show it: the merchant decides from what the page now says. An answer that was not the engine's (a sign-out, a
          // proxy's 429) says nothing new about the order, and a re-read after a sign-out would only throw the merchant out of the dialog.
          if (outcome.why !== "elsewhere") router.refresh();
          break;
      }
      return { outcome, answer };
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  // The way out of a hold that sending again cannot settle: let it go. Offered only when something says the held request is settled or can never be made as sent.
  const stuck = unsettled && (unsettled.held.deadEnd || watch[unsettled.index]?.outcomeShown?.(unsettled.held)) ? unsettled : null;
  const startOver = stuck ? () => { sharedStore.set(watch[stuck.index]!.keyPrefix, null); setFeedback(null); } : null;

  /** What the screen says: the answer of the last press, else what an earlier try (a closed dialog's, a reloaded page's) left unknown. `startOver`: the way out, or null. */
  return { feedback: feedback ?? resumed, setFeedback, busy, run, refuse, unsettled: unsettled !== null, startOver };
}
