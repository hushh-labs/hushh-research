"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { availableFeedScopes, feedScopeLabel } from "@/lib/feed/agent-scopes";
import { FeedAttentionService, type AttentionPreferences, type AttentionPreferencesPatch, type AttentionSubagentTier } from "@/lib/services/feed-attention-service";

export function FeedAttentionPreferences({ owner, getToken, isCurrent, onChanged, onDisabled }: {
  owner: string; getToken: () => Promise<string>; isCurrent: () => boolean;
  onChanged: () => Promise<void>; onDisabled: () => void;
}) {
  const [value, setValue] = useState<AttentionPreferences | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [quietStart, setQuietStart] = useState("");
  const [quietEnd, setQuietEnd] = useState("");
  const [zone, setZone] = useState("");
  const [digestTime, setDigestTime] = useState("");
  const [selectedAgent, setSelectedAgent] = useState(availableFeedScopes[0]?.[0] || "one");
  const generation = useRef(0);
  const mutations = useRef(Promise.resolve());
  const sequence = useRef(0);
  const pending = useRef(0);
  const valueRef = useRef<AttentionPreferences | null>(null);
  const load = useCallback(async () => {
    const attempt = ++generation.current;
    const current = () => generation.current === attempt && isCurrent();
    setError(null);
    try {
      const next = await FeedAttentionService.preferences({ idToken: await getToken(), isCurrent: current });
      if (!current()) return;
      valueRef.current = next; setValue(next); setQuietStart(next.quiet_hours_start ?? ""); setQuietEnd(next.quiet_hours_end ?? "");
      // Legacy quiet hours run in UTC until the owner explicitly saves a zone.
      setZone(next.time_zone || ((next.quiet_hours_start || next.quiet_hours_end)
        ? "UTC" : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"));
    } catch (failure) {
      if (!current()) return;
      if ((failure as { code?: string }).code === "FEED_ATTENTION_DISABLED") onDisabled();
      else setError("Preferences could not load. Try again.");
    }
  }, [getToken, isCurrent, onDisabled]);
  const retire = useCallback(() => { generation.current++; }, []);
  useEffect(() => { void load(); return retire; }, [load, owner, retire]);
  const save = (patch: AttentionPreferencesPatch, remove?: AttentionPreferences["muted"][number]) => {
    const before = valueRef.current;
    if (!before || !isCurrent()) return;
    const optimistic = { ...before, ...patch,
      subagent_tiers: { ...before.subagent_tiers, ...patch.subagent_tiers },
      ...(patch.clear_quiet_hours ? { quiet_hours_start: null, quiet_hours_end: null } : {}),
      muted: remove ? before.muted.filter(entry => entry.kind !== remove.kind || entry.scope_key !== remove.scope_key) : before.muted };
    valueRef.current = optimistic; setValue(optimistic);
    setBusy(true); setError(null); pending.current++;
    const order = ++sequence.current;
    const attempt = generation.current;
    const current = () => generation.current === attempt && isCurrent();
    mutations.current = mutations.current.then(async () => {
      if (!current()) return;
      const scope = { idToken: await getToken(), isCurrent: current };
      if (remove) await FeedAttentionService.deletePreference(scope, owner, remove.kind, remove.scope_key);
      const next = remove ? await FeedAttentionService.preferences(scope) : await FeedAttentionService.updatePreferences(scope, owner, patch);
      if (!current()) return;
      if (order === sequence.current) { valueRef.current = next; setValue(next); }
      try { await onChanged(); }
      catch { if (current()) setError("Saved. Feed could not refresh; reopen it to check your updates."); }
    }).catch(async failure => {
      if (!current()) return;
      if ((failure as { code?: string }).code === "FEED_ATTENTION_DISABLED") onDisabled();
      else {
        setError("Changes were not confirmed. Try again.");
        if (order === sequence.current) {
          try {
            const confirmed = await FeedAttentionService.preferences({ idToken: await getToken(), isCurrent: current });
            if (current() && order === sequence.current) { valueRef.current = confirmed; setValue(confirmed); }
          } catch { if (current() && order === sequence.current) { valueRef.current = before; setValue(before); } }
        }
      }
    }).finally(() => { pending.current--; if (current()) setBusy(pending.current > 0); });
  };
  return <div className="space-y-5 px-4 pb-6" data-testid="feed-attention-preferences" aria-busy={busy}>
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    {!value ? <Button size="action" variant="ghost" onClick={() => void load()}>Retry preferences</Button> : <>
      <div className="flex items-center justify-between gap-3 rounded-xl border border-border/60 px-3.5 py-3">
        <div><p className="text-sm font-medium">Focus mode</p><p className="text-xs text-muted-foreground">Hold routine updates. Emergencies and urgent deadlines stay visible.</p></div>
        <Button variant={value.focus_mode ? "default" : "secondary"} size="action" data-voice-control-id="feed.attention.preferences.focus" aria-label="Focus mode" aria-pressed={value.focus_mode} onClick={() => void save({ focus_mode: !value.focus_mode })}>{value.focus_mode ? "On" : "Off"}</Button>
      </div>
      <form className="space-y-3" onSubmit={event => {
        event.preventDefault();
        if (Boolean(quietStart) !== Boolean(quietEnd) || (quietStart && quietStart === quietEnd)) {
          setError("Choose a different start and end time, or clear both."); return;
        }
        void save(quietStart ? { quiet_hours_start: quietStart, quiet_hours_end: quietEnd, time_zone: zone } : { clear_quiet_hours: true, time_zone: zone });
      }}>
        <p className="text-sm font-medium">Quiet hours</p>
        <p className="text-xs text-muted-foreground">Uses the time zone below. Urgent decisions and emergencies still come through.</p>
        <label className="block space-y-1 text-xs">Time zone<Input className="min-h-11" aria-label="Feed time zone" value={zone} disabled={busy} onChange={event => setZone(event.target.value)} placeholder="Asia/Kolkata" /></label>
        <div className="grid min-w-0 grid-cols-2 gap-3">
          <label className="min-w-0 space-y-1 text-xs">From<Input className="min-h-11 min-w-0" type="time" aria-label="Quiet hours start" value={quietStart} disabled={busy} onChange={event => setQuietStart(event.target.value)} /></label>
          <label className="min-w-0 space-y-1 text-xs">Until<Input className="min-h-11 min-w-0" type="time" aria-label="Quiet hours end" value={quietEnd} disabled={busy} onChange={event => setQuietEnd(event.target.value)} /></label>
        </div>
        <div className="flex flex-wrap gap-2"><Button data-voice-control-id="feed.attention.preferences.quiet.save" type="submit" size="action" disabled={busy}>Save quiet hours</Button><Button data-voice-control-id="feed.attention.preferences.quiet.off" type="button" variant="ghost" size="action" disabled={busy} onClick={() => { setQuietStart(""); setQuietEnd(""); void save({ clear_quiet_hours: true }); }}>Turn off quiet hours</Button></div>
      </form>
      <div className="space-y-2">
        <p className="text-sm font-medium">Updates by assistant</p>
        <p className="text-xs text-muted-foreground">Workspace only hides routine updates here. Protected alerts stay visible.</p>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <MorphyCombobox aria-label="Assistant" value={selectedAgent} onValueChange={setSelectedAgent} options={availableFeedScopes.map(([key, scope]) => ({ value: key, label: scope.label }))} className="min-h-11 min-w-0" data-voice-control-id="feed.attention.preferences.agent" />
          <MorphyCombobox aria-label={`${feedScopeLabel(selectedAgent)} updates`} value={value.subagent_tiers[selectedAgent] ?? "default"} onValueChange={tier => void save({ subagent_tiers: { [selectedAgent]: tier as AttentionSubagentTier } })} className="min-h-11 min-w-0" options={[{ value: "default", label: "For you" }, { value: "digest", label: "Digest" }, { value: "workspace", label: "Workspace only" }]} data-voice-control-id="feed.attention.preferences.tier" />
        </div>
      </div>
      <div className="space-y-2"><p className="text-sm font-medium">Muted</p>
        {!value.muted.length ? <p className="text-xs text-muted-foreground">Nothing muted.</p> : value.muted.map(entry => <div key={`${entry.kind}:${entry.scope_key}`} className="flex items-center justify-between gap-2 text-sm">
          <span>{entry.kind === "mute_person" ? "Muted person" : entry.kind === "mute_category" ? `Muted ${feedScopeLabel(entry.scope_key)}` : "Hidden update type"}</span>
          <Button disabled={busy} variant="ghost" size="action" onClick={() => void save({}, entry)}>Unmute</Button>
        </div>)}
      </div>
      <div className="space-y-3"><p className="text-sm font-medium">Scheduled summaries</p>
        <p className="text-xs text-muted-foreground">Choose up to four local times. Empty summaries stay quiet. Notification delivery also needs an enabled device.</p>
        <Button disabled={!value.digest_available} size="action" variant={value.digest_enabled ? "default" : "secondary"} data-voice-control-id="feed.attention.preferences.digest" aria-label="Scheduled summaries" aria-pressed={Boolean(value.digest_enabled)} onClick={() => void save({ digest_enabled: !value.digest_enabled, time_zone: zone })}>{value.digest_enabled ? "Turn off summaries" : "Enable summaries"}</Button>
        {!value.digest_available ? <p className="text-xs text-muted-foreground">Scheduled delivery is not available on this server yet. Your saved times are retained.</p> : null}
        <div className="flex flex-wrap gap-2">{value.digest_times.map(slot => <Button key={slot} variant="secondary" size="action" disabled={busy || value.digest_times.length < 2} aria-label={`Remove digest time ${slot}`} onClick={() => void save({ digest_times: value.digest_times.filter(time => time !== slot) })}>{slot} ×</Button>)}</div>
        <form className="flex items-end gap-2" onSubmit={event => { event.preventDefault(); if (/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(digestTime) && !value.digest_times.includes(digestTime) && value.digest_times.length < 4) void save({ digest_times: [...value.digest_times, digestTime].sort(), time_zone: zone }); }}>
          <label className="min-w-0 flex-1 space-y-1 text-xs">Add a time<Input className="min-h-11" type="time" aria-label="Digest time" value={digestTime} disabled={busy} onChange={event => setDigestTime(event.target.value)} /></label><Button data-voice-control-id="feed.attention.preferences.time.add" type="submit" size="action" disabled={busy || value.digest_times.length >= 4}>Add time</Button>
        </form>
      </div>
    </>}
  </div>;
}
