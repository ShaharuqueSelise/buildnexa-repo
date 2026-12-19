// The outbox in the top bar (R2 · A3): shows only while changes are still going out or failed.
// "2 changes sending" / "1 change not saved", with Retry and Discard for each failed one.
import { CloudUpload, CloudOff, Loader2, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { canRetry, discard, retry, useOutbox } from "../../lib/outbox";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { fmt } from "../../shared/m/ui";
import { useOutboxError } from "../../shared/m/OutboxNote";

function useOnline() {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  return online;
}

export function OutboxMenu() {
  const { t } = useT();
  const entries = useOutbox();
  const online = useOnline();
  const errorText = useOutboxError();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  useEffect(() => {
    if (!entries.length) setOpen(false);
  }, [entries.length]);
  if (!entries.length) return null;

  const failed = entries.filter((e) => e.state === "failed").length;
  const going = entries.length - failed;
  const title = failed
    ? fmt(t(failed === 1 ? "outbox.notSavedOne" : "outbox.notSavedMany"), { n: failed })
    : !online
      ? fmt(t(going === 1 ? "outbox.offlineOne" : "outbox.offlineMany"), { n: going })
      : fmt(t(going === 1 ? "outbox.sendingOne" : "outbox.sendingMany"), { n: going });

  return (
    <div className="m-rel" ref={ref}>
      <button className={`m-outbox-btn${failed ? " is-failed" : ""}`} onClick={() => setOpen(!open)} aria-label={title} title={title}>
        {failed ? <TriangleAlert size={15} /> : !online ? <CloudOff size={15} /> : <CloudUpload size={15} />}
        <span>{title}</span>
      </button>
      {open ? (
        <div className="m-popover" style={{ top: 42, right: 0, width: 360 }}>
          <div className="m-row" style={{ padding: "6px 10px" }}>
            <strong>{t("outbox.title")}</strong>
          </div>
          <div className="m-popover-scroll">
            {entries.map((e) => (
              <div key={e.id} className="m-outbox-row">
                <span className="m-outbox-icon">
                  {e.state === "failed" ? <TriangleAlert size={14} /> : e.state === "sending" ? <Loader2 size={14} className="spin" /> : <CloudUpload size={14} />}
                </span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <b>{e.label}</b>
                  {e.kind ? <span className="m-outbox-state">{t(`outbox.kind.${e.kind}` as TranslationKey)}</span> : null}
                  <span className={`m-outbox-state${e.state === "failed" ? " is-failed" : ""}`}>
                    {e.state === "failed" ? errorText(e) : e.state === "sending" ? t("outbox.state.sending") : online ? t("outbox.state.waiting") : t("outbox.state.offline")}
                  </span>
                  {e.state === "failed" ? (
                    <span className="m-row" style={{ gap: 12, marginTop: 4 }}>
                      {canRetry(e) ? <button className="m-link m-small" onClick={() => void retry(e.id)}>{t("outbox.retry")}</button> : null}
                      <button className="m-link m-small" onClick={() => discard(e.id)}>{t("outbox.discard")}</button>
                    </span>
                  ) : null}
                </span>
              </div>
            ))}
          </div>
          <p className="m-small m-muted" style={{ margin: 0, padding: "8px 10px" }}>{t("outbox.keepOpen")}</p>
        </div>
      ) : null}
    </div>
  );
}
