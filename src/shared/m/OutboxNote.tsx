// A record's changes in the outbox (R2 · A3), for any screen: a quiet "Sending…" mark while they
// go out, and a note with Retry / Discard for each one the server didn't save.
import { CloudUpload, Loader2, RefreshCw } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { canRetry, discard, retry } from "../../lib/outbox";
import type { OutboxEntry } from "../../lib/outbox";
import { Button, Note } from "./ui";

/** The words for a failed change: the server's own reason, or "no connection". */
export function useOutboxError() {
  const { t } = useT();
  return (e: OutboxEntry) => (e.error === "NO_CONNECTION" ? t("outbox.noConnection") : e.error ?? t("common.error"));
}

/** "Sending…" while any of the entries is on its way; nothing otherwise. */
export function SendingMark({ entries }: { entries: OutboxEntry[] }) {
  const { t } = useT();
  const going = entries.filter((e) => e.state !== "failed");
  if (!going.length) return null;
  return (
    <span className="m-sending-mark" title={t("outbox.keepOpen")}>
      {going.some((e) => e.state === "sending") ? <Loader2 size={12} className="spin" /> : <CloudUpload size={12} />}
      {t("outbox.sendingMark")}
    </span>
  );
}

/**
 * New records still on their way to the server (a new RFI, submittal, inspection): one row each,
 * above the list they will join. "Sending…" while it goes; the reason with Retry / Discard if not saved.
 */
export function PendingCreates({ entries, sub }: { entries: OutboxEntry[]; sub?: (e: OutboxEntry) => string | undefined }) {
  const { t } = useT();
  const errorText = useOutboxError();
  if (!entries.length) return null;
  return (
    <div className="m-pending-list" aria-live="polite">
      {entries.map((e) => (
        <div key={e.id} className={`m-pending-row${e.state === "failed" ? " is-failed" : ""}`}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="m-strong m-pending-title">{e.label}</div>
            <div className="m-small m-muted">{[e.kind ? t(`outbox.kind.${e.kind}` as TranslationKey) : "", sub?.(e)].filter(Boolean).join(" · ")}</div>
            {e.state === "failed" ? <div className="m-small m-due-over">{errorText(e)}</div> : null}
          </div>
          {e.state === "failed" ? (
            <span className="m-row" style={{ gap: 6 }}>
              {canRetry(e) ? <Button small icon={<RefreshCw size={13} />} onClick={() => void retry(e.id)}>{t("outbox.retry")}</Button> : null}
              <Button small variant="ghost" onClick={() => discard(e.id)}>{t("outbox.discard")}</Button>
            </span>
          ) : (
            <span className="m-sending-mark" title={t("outbox.keepOpen")}>
              {e.state === "sending" ? <Loader2 size={13} className="spin" /> : <CloudUpload size={13} />}
              {t("outbox.sendingMark")}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

/** One line per failed change: what it was, why it failed, Retry and Discard. */
export function OutboxNote({ entries }: { entries: OutboxEntry[] }) {
  const { t } = useT();
  const errorText = useOutboxError();
  const failed = entries.filter((e) => e.state === "failed");
  if (!failed.length) return null;
  return (
    <div className="m-outbox-note">
      <Note tone="warn">
        {failed.map((e) => (
          <div key={e.id} className="m-outbox-note-row">
            <span style={{ flex: 1, minWidth: 0 }}>
              <b>{t("outbox.notSavedMark")}{e.kind ? ` · ${t(`outbox.kind.${e.kind}` as TranslationKey)}` : ""}</b>
              <span className="m-small" style={{ display: "block" }}>{errorText(e)}</span>
            </span>
            <span className="m-row" style={{ gap: 6 }}>
              {canRetry(e) ? <Button small variant="secondary" onClick={() => void retry(e.id)}>{t("outbox.retry")}</Button> : null}
              <Button small variant="ghost" onClick={() => discard(e.id)}>{t("outbox.discard")}</Button>
            </span>
          </div>
        ))}
      </Note>
    </div>
  );
}
