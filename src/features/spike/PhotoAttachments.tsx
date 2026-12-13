// Photo spike, third route (13 Dec 2026): Agents file upload + collaboration completion with
// `message.attachments`. The docs give neither the presigned-URL answer nor the attachment item
// shape, so this uploads the photo once (presigned URL → PUT → complete), shows every raw answer,
// then asks the voice agent with the file attached in several likely shapes. The voice agent's
// notes say NO PHOTO RECEIVED when the model didn't get the picture. Dev only, nothing is saved.
import { useState } from "react";
import { photoDataUrl, postBlocks } from "../../lib/ai/agents";
import { originalLink, usePhotos } from "../photos/photosApi";
import { useProjects } from "../projects/projectsApi";
import { ActionButton } from "../../shared/ui/ActionButton";
import { JsonPanel } from "../../shared/ui/JsonPanel";

const VOICE_AGENT = "5b4c3f25-09ba-4c13-8f6f-27be1b1bd3f4";
const MESSAGE = `LOG DATE: ${new Date().toISOString().slice(0, 10)}
COMPANIES:
PLACES:
TRANSCRIPT:
Photo check. In the notes, describe in one or two sentences exactly what you can see in the attached photo. If there is no photo attached, write in the notes: NO PHOTO RECEIVED.`;

type Step = { name: string; status?: number; ms: number; ok: boolean; body: unknown; check?: string };
type Uploaded = { fileId: string; name: string; url?: string; bytes: number };

/** Finds a value by any of these keys anywhere in the answer (its shape isn't documented). */
function findKey(o: unknown, keys: string[]): string | undefined {
  if (!o || typeof o !== "object") return undefined;
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (keys.includes(k) && typeof v === "string" && v) return v;
  }
  for (const v of Object.values(o as Record<string, unknown>)) {
    const f = findKey(v, keys);
    if (f) return f;
  }
  return undefined;
}

const notesOf = (body: unknown) => {
  const s = JSON.stringify(body ?? "");
  const m = /notes\\?":\s*\\?"([^"\\]*)/.exec(s);
  return m ? `notes: ${m[1]}` : "no notes in the answer";
};

export function PhotoAttachments({ file, side }: { file: File | null; side: number }) {
  const [up, setUp] = useState<Uploaded | null>(null);
  const [steps, setSteps] = useState<Step[]>([]);
  const [busy, setBusy] = useState(false);
  const add = (s: Step) => setSteps((all) => [s, ...all]);
  const { project } = useProjects();
  const photos = usePhotos(project?.ItemId);

  /** Uses a photo already in the project's Blocks Storage (the Photos page) instead of a new upload. */
  async function useProjectPhoto() {
    const photo = photos.data?.photos?.find((ph) => /^image\/(jpeg|png|webp)$/.test(ph.contentType));
    if (!project || !photo) { add({ name: "Project photo", ms: 0, ok: false, body: "No JPEG/PNG photo in this project's Photos." }); return; }
    setBusy(true);
    const s = await timed(`Original link for project photo ${photo.fileName}`, async () => ({ status: 200, body: await originalLink(project.ItemId, photo.ItemId) }));
    const url = (s.body as { url?: string } | undefined)?.url;
    if (s.ok && url) setUp({ fileId: photo.ItemId, name: photo.fileName, url, bytes: photo.sizeBytes });
    setBusy(false);
  }

  async function timed(name: string, run: () => Promise<{ status: number; body: unknown }>, check?: (b: unknown) => string) {
    const started = performance.now();
    try {
      const r = await run();
      const s = { name, status: r.status, ms: Math.round(performance.now() - started), ok: r.status > 0 && r.status < 400, body: r.body, check: check?.(r.body) };
      add(s);
      return s;
    } catch (error) {
      const s = { name, ms: Math.round(performance.now() - started), ok: false, body: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
      add(s);
      return s;
    }
  }

  async function upload() {
    if (!file) { add({ name: "Photo", ms: 0, ok: false, body: "Choose a photo first." }); return; }
    setBusy(true);
    const img = await photoDataUrl(file, side);
    if (!img) { add({ name: "Photo", ms: 0, ok: false, body: "The browser could not read this image." }); setBusy(false); return; }
    const blob = await (await fetch(img.url)).blob();
    const name = `spike-photo-${Date.now()}.jpg`;
    const bodies: Record<string, unknown>[] = [
      { name },
      { name, accessModifier: "Private", moduleName: 0 },
      { name, itemId: crypto.randomUUID(), accessModifier: "Private", tags: [], metaData: "{}" },
      { name, moduleName: 1 },
      { name, configurationName: "default" }
    ];
    let a: Step = { name: "none", ms: 0, ok: false, body: null };
    for (const [n, bd] of bodies.entries()) {
      a = await timed(`1.${n + 1} POST /agents/v4/files/presigned-url ${JSON.stringify({ ...bd, name: "…" })}`, () => postBlocks("/agents/v4/files/presigned-url", bd, 30_000));
      if (a.ok) break;
    }
    const putUrl = findKey(a.body, ["uploadUrl", "UploadUrl", "presignedUrl", "signedUrl", "url", "Url"]);
    const fileId = findKey(a.body, ["fileId", "FileId", "itemId", "ItemId", "id", "Id"]);
    if (!a.ok || !putUrl || !fileId) { add({ name: "Stopped", ms: 0, ok: false, body: `No upload link or file id found (link ${Boolean(putUrl)}, id ${Boolean(fileId)}).` }); setBusy(false); return; }
    await timed(`2. PUT the bytes (${Math.round(blob.size / 1024)} KB)`, async () => {
      const r = await fetch(putUrl, { method: "PUT", body: blob, headers: { "Content-Type": "image/jpeg", "x-ms-blob-type": "BlockBlob" } });
      return { status: r.status, body: r.status < 400 ? "uploaded" : await r.text() };
    });
    const c = await timed("3. POST /agents/v4/files/presigned-url/complete", () => postBlocks("/agents/v4/files/presigned-url/complete", { fileIds: [fileId] }, 30_000));
    if (c.ok) setUp({ fileId, name, bytes: blob.size, url: findKey(c.body, ["url", "Url", "downloadUrl", "fileUrl"]) });
    setBusy(false);
  }

  async function ask(label: string, attachments?: unknown[]) {
    setBusy(true);
    await timed(`Collaboration completion · ${label}`, () => postBlocks("/agents/v4/collaboration/completion", {
      agentId: VOICE_AGENT,
      message: { content: MESSAGE, ...(attachments ? { attachments } : {}) },
      isTemporary: true,
      isStream: false
    }, 90_000), notesOf);
    setBusy(false);
  }

  const shapes: { label: string; make: (u: Uploaded) => unknown[] }[] = [
    { label: "[{ fileId }]", make: (u) => [{ fileId: u.fileId }] },
    { label: "[{ fileId, fileName, contentType }]", make: (u) => [{ fileId: u.fileId, fileName: u.name, contentType: "image/jpeg" }] },
    { label: "[{ id, name, type }]", make: (u) => [{ id: u.fileId, name: u.name, type: "image/jpeg" }] },
    { label: "[{ file_id, file_name, mime_type }]", make: (u) => [{ file_id: u.fileId, file_name: u.name, mime_type: "image/jpeg" }] },
    { label: "[{ type: image, fileId, url }]", make: (u) => [{ type: "image", fileId: u.fileId, ...(u.url ? { url: u.url } : {}) }] },
    { label: "[\"<fileId>\"]", make: (u) => [u.fileId] },
    { label: "[{ url, name, contentType }]", make: (u) => [{ url: u.url, name: u.name, contentType: "image/jpeg" }] },
    { label: "[{ type: image_url, image_url: { url } }]", make: (u) => [{ type: "image_url", image_url: { url: u.url } }] },
    { label: "[\"<url>\"]", make: (u) => [u.url] },
    { label: "[{ file_name, file_url, file_id }]", make: (u) => [{ file_name: u.name, file_url: u.url, file_id: u.fileId }] },
    { label: "[{ file_name, file_url, file_id, file_type }]", make: (u) => [{ file_name: u.name, file_url: u.url, file_id: u.fileId, file_type: "image/jpeg" }] },
    { label: "[{ name, url, type, size }]", make: (u) => [{ name: u.name, url: u.url, type: "image/jpeg", size: u.bytes }] },
    { label: "[{ name, url, mimeType, fileId }]", make: (u) => [{ name: u.name, url: u.url, mimeType: "image/jpeg", fileId: u.fileId }] }
  ];

  return (
    <div className="panel" style={{ display: "grid", gap: 10, marginBottom: 12 }}>
      <strong>Route 3: Agents file upload + collaboration completion attachments (voice agent)</strong>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <ActionButton disabled={busy || !file} onClick={upload}>Upload the photo to Agents files</ActionButton>
        <ActionButton disabled={busy || !photos.data} onClick={useProjectPhoto}>Use a photo from the project's Photos</ActionButton>
        <ActionButton disabled={busy} onClick={() => ask("no attachment (control)")}>No attachment (control)</ActionButton>
      </div>
      {up ? <span className="muted">Photo ready: file id {up.fileId} ({Math.round(up.bytes / 1024)} KB){up.url ? " · link returned" : ""}</span> : null}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {shapes.map((s) => <ActionButton key={s.label} disabled={busy || !up} onClick={() => ask(s.label, s.make(up!))}>{s.label}</ActionButton>)}
      </div>
      {steps.map((s, i) => (
        <div key={steps.length - i} style={{ borderTop: "1px solid var(--border, #ddd)", paddingTop: 8 }}>
          <strong>{s.ok ? "OK" : "FAILED"} · {s.name}</strong>
          <div className="muted">HTTP {s.status ?? "none"} · {s.ms} ms{s.check ? ` · ${s.check}` : ""}</div>
          <JsonPanel value={s.body} />
        </div>
      ))}
    </div>
  );
}
