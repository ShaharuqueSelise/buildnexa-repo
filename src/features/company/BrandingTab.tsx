// Company admin › Branding (Block B part 3), built from the demo app's Branding tab
// (mock/src/mock/pages/CompanyAdminPage.tsx): logo, brand colour, legal name, VAT id and the
// letterhead footer, with a live email preview and a PDF letterhead preview. Saved through the
// company-people Function; every notification email and PDF report uses it from then on.
import { useEffect, useMemo, useState } from "react";
import { ImageUp, Loader2 } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { Button, Field, Note, Panel, Toasts, cx, fmt, useToasts } from "../../shared/m/ui";
import { SkTable } from "../../shared/m/Skeleton";
import { refusalText, uploadLogo, useBranding, useSaveBranding } from "./brandingApi";
import type { UploadedLogo } from "./brandingApi";

const DEFAULT_COLOR = "#0f1729";
const HEX = /^#[0-9a-f]{6}$/i;

/** White text is hard to read on a light colour: warn above this (0..1) brightness. */
function brightness(hex: string): number {
  const m = HEX.exec(hex);
  if (!m) return 0;
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

export function BrandingTab({ myName }: { myName: string }) {
  const { t } = useT();
  const { items, toast } = useToasts();
  const read = useBranding();
  const save = useSaveBranding();
  const company = read.data?.company;

  const [legalName, setLegalName] = useState("");
  const [vatId, setVatId] = useState("");
  const [color, setColor] = useState("");
  const [footer, setFooter] = useState("");
  // undefined = keep the saved logo; null = remove it; a value = the one uploaded this session.
  const [logo, setLogo] = useState<UploadedLogo | null | undefined>(undefined);
  const [uploading, setUploading] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (!company) return;
    setLegalName(company.legalName);
    setVatId(company.vatId);
    setColor(company.brandColor);
    setFooter(company.letterheadFooter);
    setLogo(undefined);
  }, [company]);

  const dirty = Boolean(company) && (
    legalName.trim() !== company!.legalName || vatId.trim() !== company!.vatId || color !== company!.brandColor || footer.trim() !== company!.letterheadFooter || logo !== undefined
  );
  const previewColor = HEX.test(color) ? color.toLowerCase() : DEFAULT_COLOR;
  const light = HEX.test(color) && brightness(color) > 0.62;
  const logoUrl = logo === undefined ? company?.logoUrl ?? "" : logo === null ? "" : logo.previewUrl;
  const name = company?.name ?? "";
  const defaultFooter = useMemo(() => {
    const a = company?.address ?? {};
    const city = [a.postalCode, a.city].filter(Boolean).join(" ");
    return [legalName.trim() || name, a.street, city, vatId.trim() ? `VAT ${vatId.trim()}` : ""].filter(Boolean).join(" · ");
  }, [company, legalName, vatId, name]);
  const footerShown = footer.trim() || defaultFooter;

  async function pick(file: File | undefined) {
    if (!file) return;
    setError(undefined);
    setUploading(0);
    try {
      const up = await uploadLogo(file, (done) => setUploading(done));
      setLogo(up);
      toast(t("brand.uploaded"));
    } catch (caught) {
      setError(refusalText(caught, t("common.error")));
    } finally {
      setUploading(undefined);
    }
  }

  async function submit() {
    if (!company || !dirty || save.isPending) return;
    setError(undefined);
    try {
      await save.mutateAsync({
        legalName: legalName.trim(),
        vatId: vatId.trim(),
        brandColor: HEX.test(color) ? color.toLowerCase() : "",
        letterheadFooter: footer.trim(),
        ...(logo === undefined ? {} : logo === null ? { logo: null } : { logo: { fileId: logo.fileId, ticket: logo.ticket, contentType: logo.contentType, sizeBytes: logo.sizeBytes } })
      });
      toast(t("brand.saved"));
    } catch (caught) {
      setError(refusalText(caught, t("common.error")));
    }
  }

  if (read.error) return <Note tone="danger">{t("brand.loadFail")}</Note>;
  if (!company) return <SkTable label={t("common.loading")} />;

  const mark = logoUrl
    ? <img src={logoUrl} alt={name} className="m-coadmin-logoimg" />
    : <span className="m-coadmin-logo" style={{ background: previewColor }}>{(name[0] ?? "B").toUpperCase()}</span>;
  // Emails and reports carry the logo only when there is one; without it the name stands alone.
  const previewMark = logoUrl ? mark : null;

  return (
    <div className="m-grid m-grid-main">
      <Toasts items={items} />
      <div>
        <Panel title={t("brand.logoTitle")}>
          {error ? <div style={{ marginBottom: 12 }}><Note tone="danger">{error}</Note></div> : null}
          <div className="m-row m-row-wrap m-coadmin-gap">
            <div className="m-coadmin-logobox">{mark}</div>
            <div className="m-stack-v">
              <label className={cx("m-btn m-btn-secondary m-btn-sm m-coadmin-upload", uploading !== undefined && "m-coadmin-dim")}>
                {uploading !== undefined ? <Loader2 className="spin" size={14} /> : <ImageUp size={14} />} {uploading !== undefined ? fmt(t("brand.uploading"), { pct: Math.round(uploading * 100) }) : t("brand.upload")}
                <input type="file" accept="image/png,image/jpeg" disabled={uploading !== undefined} onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ""; }} />
              </label>
              <span className="m-small m-muted">{t("brand.uploadHint")}</span>
              {logoUrl ? <Button small variant="ghost" onClick={() => setLogo(null)}>{t("brand.remove")}</Button> : <span className="m-small m-muted">{t("brand.noLogo")}</span>}
            </div>
          </div>
          <div className="m-form m-coadmin-mt">
            <Field label={t("brand.color")} hint={light ? <span className="m-coadmin-warn">{t("brand.lightColor")}</span> : t("brand.colorHint")}>
              <div className="m-row">
                <input type="color" className="m-coadmin-color" value={previewColor} onChange={(e) => setColor(e.target.value)} />
                <input className="m-input m-mono" value={color} placeholder={DEFAULT_COLOR} maxLength={7} onChange={(e) => setColor(e.target.value.trim())} style={{ width: 110 }} />
                {color ? <Button small variant="ghost" onClick={() => setColor("")}>{t("brand.colorReset")}</Button> : null}
              </div>
            </Field>
            <Field label={t("brand.legalName")} hint={t("brand.legalNameHint")}><input className="m-input" value={legalName} maxLength={160} placeholder={name} onChange={(e) => setLegalName(e.target.value)} /></Field>
            <Field label={t("brand.vatId")}><input className="m-input" value={vatId} maxLength={40} onChange={(e) => setVatId(e.target.value)} /></Field>
            <Field label={t("brand.footer")} hint={fmt(t("brand.footerHint"), { default: defaultFooter })} wide><input className="m-input" value={footer} maxLength={240} placeholder={defaultFooter} onChange={(e) => setFooter(e.target.value)} /></Field>
          </div>
          <div className="m-row m-coadmin-mt m-coadmin-gap">
            <Button small icon={save.isPending ? <Loader2 className="spin" size={14} /> : undefined} disabled={!dirty || save.isPending || uploading !== undefined} onClick={() => void submit()}>{t("brand.save")}</Button>
            {dirty ? <span className="m-small m-muted">{t("brand.unsaved")}</span> : null}
          </div>
        </Panel>
        <Note>{t("brand.usedOn")}</Note>
      </div>
      <div>
        <Panel title={t("brand.emailPreview")}>
          <div className="m-coadmin-email">
            <div className="m-coadmin-email-head" style={{ background: previewColor }}>{previewMark}<span>{name}</span></div>
            <div className="m-coadmin-email-body">
              <p className="m-small m-muted">{fmt(t("brand.sample.to"), { name: myName })}</p>
              <p><b>{t("brand.sample.heading")}</b></p>
              <p className="m-small">{t("brand.sample.text")}</p>
              <span className="m-coadmin-email-btn" style={{ background: previewColor, color: "#fff" }}>{t("brand.sample.button")}</span>
              <p className="m-small m-muted">{footerShown}</p>
              <p className="m-small m-muted m-coadmin-email-foot">{t("brand.sample.why")}</p>
            </div>
          </div>
        </Panel>
        <Panel title={t("brand.pdfPreview")}>
          <div className="m-coadmin-pdf">
            <div className="m-coadmin-pdf-head" style={{ borderColor: previewColor }}>
              <div className="m-row">{previewMark}<div><b>{name}</b><div className="m-small m-muted">{[company.address?.street, [company.address?.postalCode, company.address?.city].filter(Boolean).join(" ")].filter(Boolean).join(" · ")}</div></div></div>
              <div className="m-right"><b>{t("brand.sample.title")}</b><div className="m-small m-muted">{t("brand.sample.project")}</div></div>
            </div>
            <div className="m-coadmin-pdf-lines"><span /><span /><span style={{ width: "70%" }} /><span /><span style={{ width: "45%" }} /></div>
            <div className="m-coadmin-pdf-foot" style={{ borderColor: previewColor }}>{footerShown}<br />{t("brand.sample.page")}</div>
          </div>
        </Panel>
      </div>
    </div>
  );
}
