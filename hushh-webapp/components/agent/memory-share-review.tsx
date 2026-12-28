"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { reviewedShare, type ShareSelection } from "@/lib/agent/memory-share";

export function MemoryShareReview({ proposal, busy, onSend, onCancel }: {
  proposal: ShareSelection;
  busy: boolean;
  onSend: (selection: ShareSelection) => void;
  onCancel: () => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<ShareSelection | null>(null);
  const selection = preview ?? { ...proposal, items: selected };
  const message = reviewedShare(proposal, selection);

  return (
    <section aria-label="Share memories" className="space-y-3 rounded-[var(--app-card-radius-standard)] border bg-card p-4 text-sm">
      <h3 className="font-medium">Share with {proposal.name}?</h3>
      {preview ? (
        <div className="whitespace-pre-wrap break-words" aria-label="Message preview">
          {message?.body ?? "This selection changed. Edit it before sending."}
        </div>
      ) : (
        <fieldset disabled={busy} className="space-y-2">
          <legend>Choose the memories to send in a direct message.</legend>
          {proposal.items.map(item => (
            <label key={item} className="flex items-start gap-2 py-2">
              <Checkbox checked={selected.includes(item)} aria-label={item} onCheckedChange={checked =>
                setSelected(previous => checked === true ? [...previous, item] : previous.filter(value => value !== item))} />
              <span className="min-w-0 whitespace-pre-wrap break-words">{item}</span>
            </label>
          ))}
          {selected.length > 0 && !message && <p role="alert">Select fewer memories to fit one message.</p>}
        </fieldset>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button>
        {preview && <Button type="button" variant="outline" disabled={busy} onClick={() => setPreview(null)}>Edit</Button>}
        <Button type="button" disabled={busy || !message} onClick={() => {
          if (message && !busy) {
            if (preview) onSend(preview);
            else setPreview(selection);
          }
        }}>{preview ? "Send" : "Preview"}</Button>
      </div>
    </section>
  );
}
