"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@hushh/morphy/ui/button";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import type { OneLocationCircleOverview } from "@/lib/one-location/types";

/** Circle metadata uses the existing membership boundary, not the chat envelope. */
export function MessagesCircleDescription({ circle, busy, onSave }: {
  circle: OneLocationCircleOverview;
  busy: boolean;
  onSave: (description: string | null) => Promise<void>;
}) {
  const canEdit = circle.viewerCapabilities?.canManageCircle ?? circle.role === "owner";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(circle.description ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  const alive = useRef(true);
  const current = useRef({ id: circle.id, canEdit }); current.current = { id: circle.id, canEdit };
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!editing || !canEdit) {
      setDraft(circle.description ?? ""); setError(null);
      if (!canEdit) setEditing(false);
    }
  }, [canEdit, circle.description, editing]);
  useBackLayer(ROUTES.ONE_MESSAGES, editing && canEdit ? 3 : 0, () => {
    if (!writing.current && !busy) setEditing(false);
    return true;
  });
  const value = draft.trim() || null;
  const count = Array.from(draft).length;
  const dirty = value !== (circle.description ?? null);
  const save = async () => {
    if (!alive.current || !current.current.canEdit || current.current.id !== circle.id ||
      writing.current || busy || !dirty) return;
    if (count > 500 || draft.includes("\u0000")) {
      setError("Use a description of 500 characters or fewer."); return;
    }
    const id = circle.id;
    writing.current = true; setSaving(true); setError(null);
    try {
      await onSave(value);
      if (alive.current && current.current.id === id && current.current.canEdit) setEditing(false);
    } catch (reason) {
      if (alive.current && current.current.id === id &&
        !(reason instanceof DOMException && reason.name === "AbortError"))
        setError("Could not save the description. Try again.");
    } finally {
      if (alive.current && current.current.id === id) { writing.current = false; setSaving(false); }
    }
  };
  if (!circle.description && !canEdit) return null;
  return <section className="space-y-3 border-b border-border/60 pb-4" aria-label="Circle description" aria-busy={saving}>
    <div className="flex items-center justify-between gap-3">
      <h2 className="ui-text-card-title">Description</h2>
      {canEdit && !editing ? <Button type="button" variant="plain" size="compact"
        data-testid="messages-circle-description-edit"
        disabled={busy} onClick={() => { setDraft(circle.description ?? ""); setError(null); setEditing(true); }}>
        {circle.description ? "Edit description" : "Add description"}
      </Button> : null}
    </div>
    {editing && canEdit ? <>
      <Textarea aria-label="Circle description" value={draft} rows={3} disabled={saving}
        onChange={event => { setDraft(event.target.value); setError(null); }} className="resize-none text-sm" />
      <div className="flex justify-between gap-3 text-xs text-muted-foreground">
        <span>Visible to members</span><span>{count}/500</span>
      </div>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <div className="grid grid-cols-2 gap-2">
        <Button type="button" variant="plain" className="min-h-11 text-muted-foreground hover:text-foreground" disabled={saving || busy}
          onClick={() => setEditing(false)}>Cancel</Button>
        <Button type="button" className="min-h-11" disabled={saving || busy || !dirty}
          onClick={() => void save()}>Save</Button>
      </div>
    </> : circle.description ? <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{circle.description}</p> : null}
  </section>;
}
