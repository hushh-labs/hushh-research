// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { ActionMenu } from "@/components/app-ui/action-menu";
import type { ActionMenuItem } from "@/components/app-ui/action-menu";
import { DeleteForeverDialog, itemCountLabel } from "@/components/files/files-delete-forever";
import { FilesFolderDraft } from "@/components/files/files-entry-row";
import {
  classifyMediaPreviewKind,
  FilesMediaPreviewSheet,
} from "@/components/files/files-media-preview-sheet";
import type { FilesMediaPreviewTarget } from "@/components/files/files-media-preview-sheet";
import { ArrowLeft, ChevronRight, FileText, FolderLock, MoreHorizontal, Search, Upload } from "@/components/icons";
import { LocalMoveDialog } from "@/components/local-one/local-move-dialog";
import { type FilesTab, LocalPageHeader, type LocalPageProps } from "@/components/local-one/local-page";
import { LocalPersonalFiles } from "@/components/local-one/local-personal-files";
import { isPicture, readAttachment, readPicture } from "@/components/local-one/read-attachment";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { LOCAL_ATTACHMENTS_MAX } from "@/lib/desktop/agent";
import { LOCAL_ITEM_MAX_BYTES, LOCAL_ITEM_WORDS_MAX } from "@/lib/desktop/library";
import type { LocalItem, LocalLibraryBridge, LocalLibraryHit } from "@/lib/desktop/library";
import { formatFileDate, formatFileSize } from "@/lib/files/file-details";
import { ROUTES } from "@/lib/navigation/routes";
import { downloadBlobFile } from "@/lib/utils/native-download";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";

const CARD =
  "divide-y divide-[color:var(--app-separator)] overflow-hidden rounded-[var(--app-card-radius-standard)] bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-standard)]";

/** The web's Files, kept in the vault on this computer, and the files One knows the person by. */
export function LocalFiles(props: LocalPageProps) {
  const { filesTab: tab, onFiles } = props;
  const library = window.__HUSHH_DESKTOP__?.library;
  return (
    <>
      <LocalPageHeader
        title="Files"
        tabs={{
          id: "files",
          label: "Files",
          queryParam: null,
          activeValue: tab,
          tabs: [
            { value: "files", label: "Files", href: ROUTES.ONE_FILES },
            { value: "you", label: "About you", href: ROUTES.ONE_FILES },
          ],
        }}
        onTab={(next) => onFiles(next as FilesTab)}
      />
      {tab === "you" ? (
        <LocalPersonalFiles agent={props.agent} drafts={props.drafts} onDrafts={props.onDrafts} />
      ) : library ? (
        <Library library={library} onAttach={props.onAttach} />
      ) : null}
    </>
  );
}

function Library({ library, onAttach }: { library: LocalLibraryBridge } & Pick<LocalPageProps, "onAttach">) {
  const [items, setItems] = useState<LocalItem[] | "failed">();
  const [folderId, setFolderId] = useState<string | null>(null);
  const [trash, setTrash] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<LocalLibraryHit[]>();
  const [adding, setAdding] = useState("");
  /** The name being typed: for a new folder, or for an item. */
  const [naming, setNaming] = useState<{ id: string | null; name: string }>();
  const [moving, setMoving] = useState<LocalItem>();
  const [removing, setRemoving] = useState<LocalItem[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [preview, setPreview] = useState<FilesMediaPreviewTarget<LocalItem> | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  const read = useCallback(() => library.list().then(setItems, () => setItems("failed")), [library]);
  useEffect(() => void read(), [read]);

  const words = query.trim();
  useEffect(() => {
    setHits(undefined);
    if (!words) return;
    let open = true;
    const later = setTimeout(
      () => void library.search(words).then((found) => open && setHits(found), () => open && setHits([])),
      150,
    );
    return () => {
      open = false;
      clearTimeout(later);
    };
  }, [library, words, items]);

  async function act(work: () => Promise<unknown>, done?: string) {
    try {
      await work();
      if (done) toast.success(done);
    } catch {
      toast.error("That didn’t work. Try again.");
    }
    await read();
  }

  async function upload(files: File[]) {
    for (const [index, file] of files.entries()) {
      setAdding(files.length > 1 ? `Adding ${index + 1} of ${files.length}` : `Adding ${file.name}`);
      if (file.size > LOCAL_ITEM_MAX_BYTES) {
        toast.error(`${file.name} is larger than 50 MB.`);
        continue;
      }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        // Files without words, such as pictures, are kept all the same.
        const { text } = await readAttachment(file, LOCAL_ITEM_WORDS_MAX).catch(() => ({ text: "" }));
        await library.add({ name: file.name, mimeType: file.type, bytes, words: text, folderId });
      } catch {
        toast.error(`${file.name} wasn’t added. Check that the disk isn’t full.`);
      }
      await read();
    }
    setAdding("");
  }

  if (!items)
    return (
      <p role="status" className="py-4 text-sm text-muted-foreground">
        Loading
      </p>
    );
  if (items === "failed")
    return (
      <p role="alert" className="py-4 text-sm text-destructive">
        Your files couldn’t be read. Open this page again to retry.
      </p>
    );

  const path: LocalItem[] = [];
  for (let at = folderId; at; at = path[0]!.folderId) {
    const folder = items.find(({ id }) => id === at);
    if (!folder) break;
    path.unshift(folder);
  }
  const inTrash = items.filter(({ trashedAt }) => trashedAt);
  const shown = (trash ? inTrash : items.filter((item) => !item.trashedAt && item.folderId === folderId)).sort(
    (a, b) => a.kind.localeCompare(b.kind) * -1 || a.name.localeCompare(b.name, undefined, { numeric: true }),
  );

  const fileOf = async (item: LocalItem) =>
    new File([(await library.read(item.id)) as Uint8Array<ArrayBuffer>], item.name, { type: item.mimeType });

  function open(item: LocalItem) {
    if (item.kind === "folder") {
      setFolderId(item.id);
      setQuery("");
      return;
    }
    const kind = classifyMediaPreviewKind(item.name, item.mimeType, { includeTextAndBinary: true }) ?? "binary";
    void act(async () => setPreview({ entry: item, kind, bytes: await library.read(item.id) }));
  }

  function askToRemove(gone: LocalItem[]) {
    setRemoving(gone);
    setConfirming(true);
  }

  const download = (item: LocalItem) =>
    void act(async () => downloadBlobFile(await fileOf(item), item.name));

  const askOne = (item: LocalItem) =>
    void act(async () => {
      if (!item.readable) return onAttach(await readPicture(await fileOf(item)));
      const text = await library.readWords(item.id);
      const cut = text.length > LOCAL_ATTACHMENTS_MAX;
      onAttach({ name: item.name, text: text.slice(0, LOCAL_ATTACHMENTS_MAX), cut });
    });

  function actionsOf(item: LocalItem): ActionMenuItem[] {
    if (item.trashedAt)
      return [
        { id: "restore", label: "Restore", onSelect: () => void act(() => library.restore(item.id), "Restored") },
        { id: "delete-forever", label: "Delete forever", onSelect: () => askToRemove([item]) },
      ];
    const picture = isPicture({ name: item.name, type: item.mimeType });
    return [
      ...(item.readable || picture ? [{ id: "ask", label: "Ask One", onSelect: () => askOne(item) }] : []),
      ...(item.kind === "file" ? [{ id: "download", label: "Download", onSelect: () => download(item) }] : []),
      { id: "rename", label: "Rename", onSelect: () => setNaming({ id: item.id, name: item.name }) },
      { id: "move", label: "Move", onSelect: () => setMoving(item) },
      { id: "trash", label: "Move to Trash", onSelect: () => void act(() => library.trash(item.id), "Moved to Trash") },
    ];
  }

  function saveName() {
    if (!naming) return;
    const { id, name } = naming;
    setNaming(undefined);
    void act(() => (id ? library.rename(id, name) : library.createFolder(name, folderId)));
  }

  const nameForm = naming ? (
    <FilesFolderDraft
      key={naming.id ?? "new"}
      value={naming.name}
      busy={false}
      onChange={(name) => setNaming({ ...naming, name })}
      onSave={saveName}
      onCancel={() => setNaming(undefined)}
    />
  ) : null;
  const row = (item: LocalItem, detail?: string) =>
    naming?.id === item.id ? (
      nameForm
    ) : (
      <Row key={item.id} item={item} detail={detail} actions={actionsOf(item)} onOpen={trash ? undefined : open} />
    );

  return (
    <div
      className="space-y-3"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        if (!trash) void upload([...event.dataTransfer.files]);
      }}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground/75"
          />
          <Input
            aria-label="Search files"
            placeholder="Search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-11 rounded-[14px] border-[color:var(--app-card-border-standard)] bg-[color:var(--app-neutral-fill)] pl-9 pr-4 text-[16px] shadow-none sm:text-[14px]"
          />
        </div>
        <ActionMenu
          label="Files options"
          title="Files"
          triggerIcon={MoreHorizontal}
          items={[
            { id: "new-folder", label: "New folder", onSelect: () => setNaming({ id: null, name: "" }), disabled: trash },
            {
              id: "trash",
              label: trash ? "All files" : "Trash",
              onSelect: () => {
                setTrash(!trash);
                setFolderId(null);
                setQuery("");
              },
            },
          ]}
        />
        {trash ? null : (
          <Button size="prominent" disabled={Boolean(adding)} onClick={() => picker.current?.click()}>
            <Upload className="size-3.5" />
            Upload
          </Button>
        )}
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          aria-label="Choose files"
          onChange={(event) => {
            void upload([...(event.target.files ?? [])]);
            event.target.value = "";
          }}
        />
      </div>
      {trash || path.length ? (
        <Path
          steps={trash ? ["Trash"] : path.map(({ name }) => name)}
          onStep={(index) => {
            setTrash(false);
            setFolderId(index < 0 ? null : path[index]!.id);
          }}
        />
      ) : null}
      {adding ? (
        <p role="status" className="px-1 text-sm text-muted-foreground">
          {adding}
        </p>
      ) : null}
      {words ? (
        hits?.length ? (
          <div className={CARD}>{hits.map(({ item, excerpt }) => row(item, excerpt || undefined))}</div>
        ) : hits ? (
          <p className="px-1 py-6 text-center text-sm text-muted-foreground">Nothing found.</p>
        ) : null
      ) : shown.length || naming?.id === null ? (
        <>
          {trash ? (
            <div className="flex items-center justify-between gap-3 px-1">
              <p className="text-xs text-muted-foreground">Files in Trash stay until you delete them.</p>
              <Button size="sm" variant="outline" onClick={() => askToRemove(inTrash)}>
                Empty trash
              </Button>
            </div>
          ) : null}
          <div className={CARD}>
            {naming?.id === null ? nameForm : null}
            {shown.map((item) => row(item))}
          </div>
        </>
      ) : (
        <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
          <span
            aria-hidden
            className="mb-1 flex size-14 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"
          >
            <FolderLock className="size-7" />
          </span>
          <h2 className="text-xl font-semibold tracking-[-0.2px]">
            {trash ? "Trash is empty" : folderId ? "This folder is empty" : "No files yet"}
          </h2>
          {trash ? null : (
            <p className="max-w-[40ch] text-[15px] leading-snug text-[color:var(--app-secondary-label)]">
              Drop files here or choose Upload. They stay encrypted on this computer, and One can find them for you.
            </p>
          )}
        </div>
      )}
      <LocalMoveDialog
        item={moving}
        items={items}
        onClose={() => setMoving(undefined)}
        onMove={(item, to) => void act(() => library.move(item.id, to), "Moved")}
      />
      <DeleteForeverDialog
        open={confirming}
        onOpenChange={setConfirming}
        subject={removing.length === 1 ? `“${removing[0]!.name}”` : itemCountLabel(removing.length)}
        includesFolder={removing.some(({ kind }) => kind === "folder")}
        busy={false}
        onConfirm={() =>
          void act(async () => {
            for (const { id } of removing) await library.remove(id);
          }, "Deleted forever")
        }
      />
      <FilesMediaPreviewSheet target={preview} onClose={() => setPreview(null)} onDownload={download} />
    </div>
  );
}

function Row({
  item,
  detail,
  actions,
  onOpen,
}: {
  item: LocalItem;
  detail?: string;
  actions: ActionMenuItem[];
  onOpen?: (item: LocalItem) => void;
}) {
  const Icon = item.kind === "folder" ? FolderLock : FileText;
  const about =
    detail ??
    (item.kind === "folder" ? null : [formatFileSize(item.size), formatFileDate(item.updatedAt)].filter(Boolean).join(" · "));
  return (
    <div
      data-file-row={item.id}
      className="relative flex min-h-[60px] min-w-0 items-center gap-3 px-4 py-2 transition-colors hover:bg-foreground/[0.025]"
    >
      <span
        aria-hidden
        className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.045] text-muted-foreground"
      >
        <Icon className="size-[18px]" />
      </span>
      <div className="min-w-0 flex-1">
        {onOpen ? (
          // The whole row opens it. Its menu stays above.
          <button
            type="button"
            className="block max-w-full break-words text-left text-one-label font-medium leading-5 after:absolute after:inset-0 after:content-['']"
            onClick={() => onOpen(item)}
          >
            {item.name}
          </button>
        ) : (
          <p className="break-words text-one-label font-medium leading-5">{item.name}</p>
        )}
        {about ? (
          <p className="mt-0.5 text-one-caption leading-4 tabular-nums text-muted-foreground [overflow-wrap:anywhere]">
            {about}
          </p>
        ) : null}
      </div>
      <div className="relative z-10 shrink-0">
        <ActionMenu
          label={`Actions for ${item.name}`}
          title={item.name}
          items={actions}
          trigger={
            <Button
              type="button"
              variant="ghost"
              size="icon-touch"
              aria-label={`Actions for ${item.name}`}
              className="-me-2 size-10 rounded-full text-muted-foreground"
            >
              <MoreHorizontal aria-hidden className="size-5" />
            </Button>
          }
        />
      </div>
    </div>
  );
}

/** The way back up. Step -1 is the top. */
function Path({ steps, onStep }: { steps: string[]; onStep: (index: number) => void }) {
  return (
    <div className="flex min-h-11 min-w-0 items-center gap-2">
      <Button
        variant="ghost"
        size="icon-touch"
        aria-label="Up one level"
        onClick={() => onStep(steps.length - 2)}
        className="shrink-0 rounded-full bg-[color:var(--app-neutral-fill)] text-foreground"
      >
        <ArrowLeft className="size-4" />
      </Button>
      <nav aria-label="Folder path" className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 text-one-label">
        {["All files", ...steps].map((name, index) =>
          index === steps.length ? (
            <span key={index} aria-current="page" className="min-w-0 break-words font-semibold">
              {name}
            </span>
          ) : (
            <span key={index} className="flex min-w-0 max-w-full items-center gap-1">
              <button
                type="button"
                onClick={() => onStep(index - 1)}
                className="min-w-0 break-words text-left text-muted-foreground hover:text-foreground"
              >
                {name}
              </button>
              <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground/70" />
            </span>
          ),
        )}
      </nav>
    </div>
  );
}
