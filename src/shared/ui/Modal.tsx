import { useEffect } from "react";
import type { ReactNode } from "react";
import { X } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";

// A generic overlay used by the older create/edit/delete dialogs: Escape and the × close it;
// a click on the backdrop does not, so a half-filled form never vanishes under a stray click.
export function Modal({ children, onClose, title }: { children: ReactNode; onClose: () => void; title: string }) {
  const { t } = useT();
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className="modal-backdrop" role="presentation">
      <div aria-modal="true" className="modal" role="dialog">
        <div className="modal-header">
          <h3>{title}</h3>
          <button className="icon-button" onClick={onClose} aria-label={t("common.close")}>
            <X size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
