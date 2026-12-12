// Photo spike, second route (12 Dec 2026). The chat endpoints refuse images, but the Agents
// "Direct queries" endpoint (docs.seliseblocks.com/reference/agents/sessions, "Query a model")
// takes `images`, a system prompt, a model id and a JSON schema for the answer, with no saved agent.
// The docs type `images` only as any[], so this tries the likely forms side by side, plus a control
// with no photo: with a defect photo isDefect should be true and the title should name what is in it.
import { useState } from "react";
import { photoDataUrl, postBlocks } from "../../lib/ai/agents";
import { blocksClient } from "../../lib/blocks/client";
import { ActionButton } from "../../shared/ui/ActionButton";
import { JsonPanel } from "../../shared/ui/JsonPanel";

const INSTRUCTIONS = `You look at one photo taken on a construction site and suggest a punch list item for it: a short title naming the defect, the trade that should fix it, and a priority.

The message has a photo and a text with these parts:
TRADES: the project's trades, one per line, as "code | name".
RECENT TITLES: titles of recent punch items on this project, one per line, to show the style and language. May be empty.
PLACE: where the photo was taken, if known (for example "Level 2 · Bathroom 2" or "Pinned on M-101 · rev B"). May be empty.

Answer only with JSON that matches the schema. No other text.

Rules
1. Describe only what you can see in the photo. Never invent measurements, brands, causes or people.
2. isDefect is true only if the photo shows something on a building site that needs fixing, finishing, cleaning or checking. A person, a document, a screen, a blurry or dark photo, or a finished surface with nothing visibly wrong: isDefect false, and leave title, description and tradeCode empty. If there is no photo at all, isDefect false and description "NO PHOTO".
3. title: what is wrong and where on the object, 3 to 8 words, like a site manager writes it: "Cracked tile at shower door", "Missing socket cover", "Paint run on door frame". No full stop. Do not start with "Photo of" or "There is".
4. description: one or two short sentences with what you see that helps the trade find and fix it. Empty if the title says it all.
5. tradeCode: the code from TRADES whose trade would fix this. Use "" if no trade fits or you are unsure. Use only codes from the list.
6. priority: "high" only for something unsafe or that stops other work (open edges, exposed live wires, missing guard rails, water leaking, blocked escape routes). "low" for purely cosmetic marks. Otherwise "normal".
7. safety: true only if the photo shows a risk of someone getting hurt. safetyReason: one short sentence saying what the risk is; "" when safety is false.
8. confidence: "high" if the defect is plain to see, "medium" if you are fairly sure, "low" if you are guessing.
9. Write title, description and safetyReason in the language of RECENT TITLES; if there are none, in English.`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["isDefect", "title", "description", "tradeCode", "priority", "safety", "safetyReason", "confidence"],
  properties: {
    isDefect: { type: "boolean" },
    title: { type: "string", maxLength: 120 },
    description: { type: "string", maxLength: 400 },
    tradeCode: { type: "string", description: "A code from TRADES, or empty" },
    priority: { type: "string", enum: ["low", "normal", "high"] },
    safety: { type: "boolean" },
    safetyReason: { type: "string", maxLength: 200 },
    confidence: { type: "string", enum: ["low", "medium", "high"] }
  }
};

const QUERY = `TRADES:
EL | Electrical
PL | Plumbing
DR | Drywall
PA | Paint
FL | Flooring
CA | Carpentry
RECENT TITLES:
Crack in the tank wall
Missing skirting in corridor
PLACE:
Level 2 · Bathroom 2`;

type Form = "dataUrl" | "base64" | "urlObject" | "imageUrlPart" | "link" | "none";
const FORMS: { form: Form; label: string }[] = [
  { form: "dataUrl", label: "data URL string" },
  { form: "base64", label: "plain base64 string" },
  { form: "urlObject", label: "{ url: dataURL }" },
  { form: "imageUrlPart", label: "{ type: image_url, image_url: { url } }" },
  { form: "link", label: "https link (field above)" },
  { form: "none", label: "no photo (control)" }
];

function imagesFor(form: Form, dataUrl: string, link: string): unknown[] | undefined {
  if (form === "link") return [link];
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  if (form === "dataUrl") return [dataUrl];
  if (form === "base64") return [base64];
  if (form === "urlObject") return [{ url: dataUrl }];
  if (form === "imageUrlPart") return [{ type: "image_url", image_url: { url: dataUrl } }];
  return undefined;
}

/** Finds the model's JSON answer anywhere in the reply (the reply shape isn't documented). */
function findAnswer(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 6 || value == null) return undefined;
  if (typeof value === "string") {
    const s = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
    if (!s.startsWith("{")) return undefined;
    try {
      return findAnswer(JSON.parse(s), depth + 1);
    } catch {
      return undefined;
    }
  }
  if (typeof value !== "object") return undefined;
  if ("isDefect" in (value as object)) return value as Record<string, unknown>;
  for (const v of Object.values(value as object)) {
    const found = findAnswer(v, depth + 1);
    if (found) return found;
  }
  return undefined;
}

type Run = { label: string; status?: number; ms: number; check: string; body: unknown };
type Model = { id?: string; provider?: string; model_name?: string; model_name_label?: string; model_type?: string };

export function PhotoDirectQuery({ file, side }: { file: File | null; side: number }) {
  const [modelId, setModelId] = useState("");
  const [models, setModels] = useState<Model[] | null>(null);
  const [modelsRaw, setModelsRaw] = useState<unknown>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState("");

  async function listModels() {
    setBusy(true);
    try {
      const res = await blocksClient.http.send("/agents/v4/agents/models", { method: "GET", headers: { Accept: "application/json" } });
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        /* keep the text */
      }
      const list = (Array.isArray(body) ? body : ((body as { data?: unknown })?.data ?? [])) as Model[];
      setModels(Array.isArray(list) ? list : []);
      setModelsRaw(res.ok ? null : { status: res.status, body });
      const haiku = (Array.isArray(list) ? list : []).find((m) => /haiku/i.test(`${m.model_name} ${m.model_name_label}`));
      if (haiku?.id && !modelId) setModelId(haiku.id);
    } catch (error) {
      setModelsRaw(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
    setBusy(false);
  }

  async function run(form: Form, label: string) {
    setBusy(true);
    const started = performance.now();
    let images: unknown[] | undefined;
    if (form === "link") {
      images = imagesFor(form, "", link.trim());
    } else if (form !== "none") {
      const img = file ? await photoDataUrl(file, side) : undefined;
      if (!img) {
        setRuns((all) => [{ label, ms: 0, check: file ? "the browser could not read this image" : "choose a photo first", body: null }, ...all]);
        setBusy(false);
        return;
      }
      images = imagesFor(form, img.url, "");
      label = `${label} · ${img.width}×${img.height}, ${Math.round(img.bytes / 1024)} KB`;
    }
    const body: Record<string, unknown> = {
      query: QUERY,
      base_prompt: INSTRUCTIONS,
      response_type: "json",
      response_format: JSON.stringify(SCHEMA),
      call_from: "buildnexa-photo-spike",
      event_enabled: false
    };
    if (modelId.trim()) body.model_id = modelId.trim();
    if (images) body.images = images;
    try {
      const r = await postBlocks("/agents/v4/ai-agent/query/stream", body, 90_000);
      const answer = findAnswer(r.body);
      const check = answer
        ? `isDefect ${String(answer.isDefect)} · "${String(answer.title ?? "")}" · trade ${String(answer.tradeCode ?? "")} · ${String(answer.priority ?? "")}${answer.safety ? " · SAFETY" : ""} · ${String(answer.description ?? "")}`
        : "no JSON answer found";
      setRuns((all) => [{ label, status: r.status, ms: Math.round(performance.now() - started), check, body: r.body }, ...all]);
    } catch (error) {
      setRuns((all) => [{ label, ms: Math.round(performance.now() - started), check: "request failed", body: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }, ...all]);
    }
    setBusy(false);
  }

  return (
    <div className="panel" style={{ display: "grid", gap: 12, marginBottom: 12 }}>
      <strong>Route 2: Direct query (POST /agents/v4/ai-agent/query/stream), no saved agent</strong>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}>
        <ActionButton disabled={busy} onClick={listModels}>List models</ActionButton>
        <label style={{ flex: 1, minWidth: 260 }}>Model id (empty = the service default)<input value={modelId} onChange={(e) => setModelId(e.target.value)} /></label>
      </div>
      {models && (
        <div className="muted" style={{ maxHeight: 160, overflow: "auto", fontSize: 12 }}>
          {models.length === 0 ? "No models came back." : models.map((m) => (
            <div key={m.id ?? m.model_name}>
              <button type="button" style={{ background: "none", border: 0, padding: 0, color: "inherit", textDecoration: "underline", cursor: "pointer" }} onClick={() => setModelId(m.id ?? "")}>{m.model_name_label ?? m.model_name}</button> · {m.provider} · {m.model_type} · {m.id}
            </div>
          ))}
        </div>
      )}
      {modelsRaw != null && <JsonPanel value={modelsRaw} />}
      <label>Photo link (https) for the link form<input value={link} onChange={(e) => setLink(e.target.value)} /></label>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {FORMS.map((f) => (
          <ActionButton key={f.form} disabled={busy || (f.form === "link" ? !link.trim() : f.form !== "none" && !file)} onClick={() => run(f.form, f.label)}>{f.label}</ActionButton>
        ))}
      </div>
      {runs.map((r, i) => (
        <div key={runs.length - i} className="panel">
          <strong>{r.label}</strong>
          <div className="muted">HTTP {r.status ?? "none"} · {r.ms} ms · {r.check}</div>
          <JsonPanel value={r.body} />
        </div>
      ))}
    </div>
  );
}
