// "From Documents" (R2): attach a file that is already in the project's Documents to the record
// being written (an RFI, a reply, a submittal step, a change order, the minutes of a meeting),
// instead of downloading and uploading it again. The documents Function signs the current version
// like a fresh upload, so the record's own Function accepts it unchanged. Only files in folders
// the person's role sees are listed.
import { FolderOpen, Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { Button, Checkbox, Dialog, Empty, Note, SearchInput, fmt } from "../../shared/m/ui";
import type { ToastTone } from "../../shared/m/ui";
import { attachFromDocuments, useDocuments } from "../documents/documentsApi";
import { fileSize } from "./files";
import type { NewAttachment } from "./files";

export function FromDocumentsDialog({ projectId, room, onPick, onClose, toast }: {
  projectId: string;
  /** How many more files the record takes. */
  room: number;
  onPick: (files: NewAttachment[]) => void;
  onClose: () => void;
  toast: (text: string, tone?: ToastTone) => void;
}) {
  const { t } = useT();
  const docs = useDocuments(projectId);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  // This window can open over another one (a New RFI form): Escape closes only this window.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const groups = useMemo(() => {
    const listing = docs.data;
    if (!listing) return [];
    const q = query.trim().toLowerCase();
    return listing.folders
      .map((f) => ({
        folder: f,
        files: listing.documents
          .filter((d) => d.folderId === f.ItemId && !d.trashed && (!q || d.name.toLowerCase().includes(q) || f.name.toLowerCase().includes(q)))
          .sort((a, b) => a.name.localeCompare(b.name))
      }))
      .filter((g) => g.files.length);
  }, [docs.data, query]);

  const toggle = (id: string, on: boolean) => setChosen((c) => (on ? (c.length < Math.min(10, room) ? [...c, id] : c) : c.filter((x) => x !== id)));

  async function attach() {
    setBusy(true);
    try {
      onPick(await attachFromDocuments(projectId, chosen));
      onClose();
    } catch (error) {
      toast(error instanceof Error && error.message ? error.message : t("files.failed"), "warn");
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <Dialog
      title={t("files.fromDocsTitle")}
      onClose={onClose}
      size="md"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
          <Button disabled={!chosen.length || busy} icon={busy ? <Loader2 className="spin" size={14} /> : undefined} onClick={() => void attach()}>
            {fmt(t("files.fromDocsAttach"), { count: chosen.length || "" }).trim()}
          </Button>
        </>
      }
    >
      <div className="m-fromdocs">
        <Note>{t("files.fromDocsHint")}</Note>
        {docs.isLoading ? (
          <div className="m-fromdocs-wait"><Loader2 className="spin" size={18} /></div>
        ) : docs.isError ? (
          <Empty icon={<FolderOpen size={22} />} title={t("files.fromDocsNoAccess")} />
        ) : (
          <>
            <SearchInput value={query} onChange={setQuery} placeholder={t("files.fromDocsSearch")} />
            {groups.length ? (
              <div className="m-fromdocs-list">
                {groups.map((g) => (
                  <section key={g.folder.ItemId}>
                    <h4 className="m-fromdocs-folder">{g.folder.name}</h4>
                    {g.files.map((d) => (
                      <div key={d.ItemId} className="m-fromdocs-row">
                        <Checkbox
                          checked={chosen.includes(d.ItemId)}
                          onChange={(on) => toggle(d.ItemId, on)}
                          label={<span className="m-fromdocs-name">{d.name}</span>}
                        />
                        <span className="m-muted m-mono">v{d.currentVersion}</span>
                        <span className="m-muted">{fileSize(d.sizeBytes)}</span>
                      </div>
                    ))}
                  </section>
                ))}
              </div>
            ) : (
              <Empty icon={<FolderOpen size={22} />} title={t("files.fromDocsEmpty")}>{t("files.fromDocsEmptyHint")}</Empty>
            )}
          </>
        )}
      </div>
    </Dialog>,
    document.body
  );
}
