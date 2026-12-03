// Import punch items from a CSV (Block B, part 2): the owner's defect list pasted from Excel or
// picked as a file. The rows are parsed and shown first, with the column mapping guessed from
// the headings and changeable per column; every row is checked here the way the Function checks
// it (title, location, a company on the project, a known trade, a priority, a due date that is
// not past), and the list goes to the server only when every row is clean. The rows travel in
// parts under one batch id, so a dropped connection is finished by pressing Import again and no
// item is made twice.
import { useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { FileUp, Upload } from "lucide-react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import type { TranslationKey } from "../../lib/i18n/dictionary";
import { parseCsv } from "../../lib/csv";
import { tradeOf } from "../../lib/trades";
import { Badge, Button, Dialog, Note, Select, cx, fmt } from "../../shared/m/ui";
import type { ToastTone } from "../../shared/m/ui";
import { FunctionRefused } from "../../lib/blocks/functions";
import { IMPORT_MAX_ROWS, runImport } from "./punchApi";
import type { ImportRow, PunchList } from "./punchApi";

type FieldKey = "title" | "location" | "company" | "trade" | "priority" | "dueDate" | "description";
const FIELDS: FieldKey[] = ["title", "location", "company", "trade", "priority", "dueDate", "description"];
const REQUIRED: FieldKey[] = ["title", "location", "company"];
// Heading words that pick a column (English and German, lower case, no accents).
const HEADINGS: Record<FieldKey, string[]> = {
  title: ["title", "item", "defect", "description of defect", "mangel", "titel", "beschreibung des mangels", "punkt"],
  location: ["location", "where", "room", "area", "ort", "raum", "bereich", "standort"],
  company: ["company", "subcontractor", "contractor", "trade partner", "firma", "unternehmen", "nachunternehmer", "subunternehmer"],
  trade: ["trade", "gewerk"],
  priority: ["priority", "prio", "priorität", "prioritat"],
  dueDate: ["due", "due date", "deadline", "fällig", "fallig", "frist", "termin"],
  description: ["description", "notes", "note", "details", "comment", "beschreibung", "bemerkung", "hinweis"]
};
const PRIORITY_WORDS: Record<string, "low" | "normal" | "high"> = {
  low: "low", niedrig: "low", gering: "low", "1": "low",
  normal: "normal", medium: "normal", mittel: "normal", "2": "normal",
  high: "high", hoch: "high", urgent: "high", dringend: "high", "3": "high"
};

const plain = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();

/** yyyy-mm-dd, dd.mm.yyyy, dd/mm/yyyy or d.m.yy → yyyy-mm-dd; "" when it is not a date. */
export function isoDate(v: string): string {
  const s = v.trim();
  if (!s) return "";
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  let y = 0;
  let mo = 0;
  let d = 0;
  if (m) [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else if ((m = /^(\d{1,2})[./](\d{1,2})[./](\d{2,4})$/.exec(s))) {
    d = Number(m[1]);
    mo = Number(m[2]);
    y = Number(m[3]);
    if (y < 100) y += 2000;
  } else return "";
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return "";
  return date.toISOString().slice(0, 10);
}

function guessMapping(headers: string[]): Partial<Record<FieldKey, number>> {
  const out: Partial<Record<FieldKey, number>> = {};
  const used = new Set<number>();
  for (const key of FIELDS) {
    const words = HEADINGS[key];
    // An exact heading first, then one that starts with the word.
    let i = headers.findIndex((h, k) => !used.has(k) && words.includes(plain(h)));
    if (i < 0) i = headers.findIndex((h, k) => !used.has(k) && words.some((w) => plain(h).startsWith(w)));
    if (i >= 0) {
      out[key] = i;
      used.add(i);
    }
  }
  return out;
}

type Checked = ImportRow & { companyId: string; companyName: string; tradeName: string; problems: string[] };

export function ImportDialog({ projectId, projectNumber, today, data, onClose, toast }: {
  projectId: string; projectNumber: string; today: string; data: PunchList; onClose: () => void; toast: (text: string, tone?: ToastTone) => void;
}) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [source, setSource] = useState("");
  const [hasHeader, setHasHeader] = useState(true);
  const [mapping, setMapping] = useState<Partial<Record<FieldKey, number>>>({});
  const [touched, setTouched] = useState(false);
  const [batchId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [done, setDone] = useState(0);

  const table = useMemo(() => parseCsv(text.replace(/^﻿/, ""), IMPORT_MAX_ROWS + 2).filter((r) => r.some((c) => c.trim())), [text]);
  const headers = useMemo(() => (hasHeader && table[0] ? table[0].map((h, i) => h.trim() || `${t("pimp.column")} ${i + 1}`) : (table[0] ?? []).map((_, i) => `${t("pimp.column")} ${i + 1}`)), [table, hasHeader, t]);
  const body = useMemo(() => (hasHeader ? table.slice(1) : table), [table, hasHeader]);
  const map = useMemo(() => (touched ? mapping : hasHeader ? guessMapping(headers) : {}), [touched, mapping, hasHeader, headers]);
  const tooMany = body.length > IMPORT_MAX_ROWS;

  const companies = data.companies;
  const byName = useMemo(() => new Map(companies.map((c) => [plain(c.companyName), c])), [companies]);

  const rows: Checked[] = useMemo(() => body.slice(0, IMPORT_MAX_ROWS).map((cells, i) => {
    const cell = (k: FieldKey) => (map[k] === undefined ? "" : (cells[map[k]!] ?? "").trim());
    const problems: string[] = [];
    const title = cell("title").replace(/\s+/g, " ");
    if (title.length < 3) problems.push(t("pimp.p.title"));
    const location = cell("location").replace(/\s+/g, " ");
    if (!location) problems.push(t("pimp.p.location"));
    const company = cell("company");
    const co = byName.get(plain(company));
    if (!co) problems.push(company ? fmt(t("pimp.p.company"), { name: company }) : t("pimp.p.noCompany"));
    const tradeText = cell("trade");
    const trade = tradeText ? tradeOf(data.trades, tradeText) : undefined;
    if (tradeText && !trade) problems.push(fmt(t("pimp.p.trade"), { trade: tradeText }));
    if (trade && !trade.isActive) problems.push(fmt(t("pimp.p.tradeOff"), { trade: trade.name }));
    const prioText = cell("priority");
    const priority = prioText ? PRIORITY_WORDS[plain(prioText)] : "normal";
    if (!priority) problems.push(fmt(t("pimp.p.priority"), { value: prioText }));
    const dueText = cell("dueDate");
    const dueDate = dueText ? isoDate(dueText) : "";
    if (dueText && !dueDate) problems.push(fmt(t("pimp.p.date"), { value: dueText }));
    if (dueDate && dueDate < today) problems.push(fmt(t("pimp.p.past"), { date: dueDate }));
    return {
      line: i + (hasHeader ? 2 : 1),
      title, location, company, companyId: co?.companyId ?? "", companyName: co?.companyName ?? "",
      trade: trade?.code, tradeName: trade?.name ?? "", priority: priority ?? "normal", dueDate: dueDate || undefined,
      description: cell("description") || undefined, problems
    };
  }), [body, map, byName, data.trades, today, hasHeader, t]);
  const bad = rows.filter((r) => r.problems.length).length;
  const missing = REQUIRED.filter((k) => map[k] === undefined);
  const ready = rows.length > 0 && !bad && !missing.length && !tooMany && !busy;

  function pick(file: File) {
    setSource(file.name.slice(0, 80));
    file.text().then((s) => { setText(s); setTouched(false); setError(undefined); }, () => toast(t("pimp.readFail"), "warn"));
  }

  async function run() {
    if (!ready) return;
    setBusy(fmt(t("pimp.importing"), { done: 0, total: rows.length }));
    setError(undefined);
    try {
      const out = await runImport(queryClient, projectId, batchId, source || t("pimp.pasted"), rows.map(({ line, title, location, company, companyId, trade, priority, dueDate, description }) => ({ line, title, location, company: companyId ? company : company, trade, priority, dueDate, description })), (n) => {
        setDone(n);
        setBusy(fmt(t("pimp.importing"), { done: n, total: rows.length }));
      });
      const numbers = out.items.map((i) => i.number);
      toast(out.created ? fmt(t("pimp.done"), { count: out.created, first: numbers[0] ?? "", last: numbers[numbers.length - 1] ?? "" }) : t("pimp.doneNone"), "good");
      onClose();
    } catch (e) {
      const made = done;
      const msg = e instanceof FunctionRefused ? e.message : String((e as Error)?.message ?? e);
      setError(made ? fmt(t("pimp.failedAfter"), { made, error: msg }) : msg);
      setBusy(undefined);
    }
  }

  const fieldLabel = (k: FieldKey) => t(`pimp.f.${k}` as TranslationKey);
  const columnOptions = [{ value: "", label: t("pimp.noColumn") }, ...headers.map((h, i) => ({ value: String(i), label: h }))];

  return (
    <Dialog
      title={t("pimp.title")}
      onClose={onClose}
      size="xl"
      footer={
        <>
          <span className="m-small m-muted m-import-foot">
            {busy ? busy : rows.length ? (bad ? fmt(t("pimp.badCount"), { bad, total: rows.length }) : fmt(t("pimp.readyCount"), { total: rows.length })) : ""}
          </span>
          <Button variant="secondary" onClick={onClose} disabled={Boolean(busy)}>{t("common.cancel")}</Button>
          <Button icon={<Upload size={15} />} onClick={run} disabled={!ready} title={missing.length ? fmt(t("pimp.missing"), { fields: missing.map(fieldLabel).join(", ") }) : undefined}>
            {rows.length && !bad ? fmt(t("pimp.importN"), { count: rows.length }) : t("pimp.import")}
          </Button>
        </>
      }
    >
      <div className="m-import">
        <p className="m-muted m-small">{fmt(t("pimp.intro"), { max: IMPORT_MAX_ROWS })}</p>
        <div className="m-import-source">
          <textarea
            className="m-input m-import-paste"
            value={text}
            onChange={(e) => { setText(e.target.value); setTouched(false); setError(undefined); if (!source) setSource(""); }}
            placeholder={t("pimp.paste")}
            rows={4}
            disabled={Boolean(busy)}
            aria-label={t("pimp.paste")}
          />
          <div className="m-import-pick">
            <Button variant="secondary" icon={<FileUp size={15} />} onClick={() => fileInput.current?.click()} disabled={Boolean(busy)}>{t("pimp.pickFile")}</Button>
            <input ref={fileInput} type="file" accept=".csv,.txt,text/csv,text/plain" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); e.target.value = ""; }} />
            {source ? <span className="m-small m-muted">{source}</span> : null}
            <label className="m-small m-import-header">
              <input type="checkbox" checked={hasHeader} onChange={(e) => { setHasHeader(e.target.checked); setTouched(false); }} disabled={Boolean(busy)} /> {t("pimp.firstRowHeads")}
            </label>
          </div>
        </div>

        {table.length ? (
          <>
            <div className="m-import-map">
              {FIELDS.map((k) => (
                <label key={k} className="m-field">
                  <span className="m-field-label">{fieldLabel(k)}{REQUIRED.includes(k) ? " *" : ""}</span>
                  <Select
                    value={map[k] === undefined ? "" : String(map[k])}
                    onChange={(v) => { setTouched(true); setMapping({ ...map, [k]: v === "" ? undefined : Number(v) }); }}
                    options={columnOptions}
                    disabled={Boolean(busy)}
                  />
                </label>
              ))}
            </div>
            {missing.length ? <Note tone="warn">{fmt(t("pimp.missing"), { fields: missing.map(fieldLabel).join(", ") })}</Note> : null}
            {tooMany ? <Note tone="danger">{fmt(t("pimp.tooMany"), { max: IMPORT_MAX_ROWS, count: body.length })}</Note> : null}
            {error ? <Note tone="danger">{error}</Note> : null}
            <div className="m-table-wrap m-import-preview">
              <table className="m-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>{fieldLabel("title")}</th>
                    <th>{fieldLabel("location")}</th>
                    <th>{fieldLabel("company")}</th>
                    <th>{fieldLabel("trade")}</th>
                    <th>{fieldLabel("priority")}</th>
                    <th>{fieldLabel("dueDate")}</th>
                    <th>{t("pimp.check")}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.line} className={cx(r.problems.length > 0 && "m-import-bad")}>
                      <td className="m-muted">{r.line}</td>
                      <td>
                        <div>{r.title || <span className="m-muted">—</span>}</div>
                        {r.description ? <div className="m-small m-muted">{r.description}</div> : null}
                      </td>
                      <td>{r.location || <span className="m-muted">—</span>}</td>
                      <td>{r.companyName || <span className="m-muted">{r.company || "—"}</span>}</td>
                      <td>{r.tradeName ? <Badge tone="gray">{r.trade} · {r.tradeName}</Badge> : <span className="m-muted">{t("pimp.tradeOfCompany")}</span>}</td>
                      <td>{t(`punch.priority.${r.priority ?? "normal"}` as TranslationKey)}</td>
                      <td>{r.dueDate ?? <span className="m-muted">{t("pimp.defaultDue")}</span>}</td>
                      <td>{r.problems.length ? <span className="m-import-problem">{r.problems.join(" · ")}</span> : <Badge tone="green">{t("pimp.ok")}</Badge>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <Note tone="info">{t("pimp.columnsHint")}</Note>
        )}
      </div>
    </Dialog>
  );
}
