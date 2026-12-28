import { Button } from "../../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../../../../components/ui/dialog.tsx";

export function DisconnectDialog({ provider, live, open, onOpenChange, busy, onConfirm }: {
  provider: "Stripe" | "PayPal";
  live: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={next => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="max-w-[480px]" showClose={false}>
        <DialogTitle>Disconnect {provider}?</DialogTitle>
        <DialogDescription>
          {provider === "Stripe"
            ? "New checkouts will stop using this connection. Pending authorizations, refunds and disputes may require renewed access."
            : "Disconnecting stops new payments. Existing orders stay linked to this account for refunds and disputes."}
        </DialogDescription>
        {provider === "Stripe" && (
          <dl className="mt-3 grid grid-cols-[1fr_auto] gap-2 px-4 py-3 text-[13px] [&_dd]:text-right [&_dt]:text-muted">
            <dt>Connected provider</dt><dd>Stripe</dd>
            <dt>Mode</dt><dd>{live ? "Live" : "Test"}</dd>
          </dl>
        )}
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="button" disabled={busy} onClick={onConfirm}>{busy ? "Disconnecting…" : `Disconnect ${provider}`}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
