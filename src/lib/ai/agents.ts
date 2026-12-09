// Calls to Blocks AI (Agents service) as the signed-in user: the app's Blocks client sends the session
// cookie, so no key is in the page. Used by the voice daily log (features/dailyLogs/voiceLog.ts) and
// the punch-item-from-photo suggestion (docs/ai/PUNCH_FROM_PHOTO_AGENT.md).
import { blocksClient } from "../blocks/client";

export type AgentReply = { status: number; body: unknown };

/** POSTs to a Blocks path. A call that hangs gives up after `timeoutMs` and comes back as status 0,
 *  so a screen never spins forever. The body is parsed as JSON when it is JSON. */
export async function postBlocks(path: string, body: unknown, timeoutMs: number, headers?: Record<string, string>): Promise<AgentReply> {
  const abort = new AbortController();
  const timer = window.setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await blocksClient.http.send(path, { method: "POST", body, headers: { Accept: "application/json", ...headers }, signal: abort.signal });
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return { status: res.status, body: text };
    }
  } catch (error) {
    if (abort.signal.aborted) return { status: 0, body: "timed out" };
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}

/** One message's content: plain text, or text and images in the OpenAI-style parts form. */
export type AgentContent = string | ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[];

/** Asks a Blocks Agent one question (user mode, no history). */
export function askAgent(agentId: string, content: AgentContent, timeoutMs: number): Promise<AgentReply> {
  return postBlocks("/agents/v4/v1/chat/completions", { model: agentId, messages: [{ role: "user", content }], stream: false }, timeoutMs, { "x-blocks-auth-mode": "user" });
}

/** The agent's answer text from a chat-completions reply. */
export const replyText = (body: unknown): unknown => (body as { choices?: { message?: { content?: unknown } }[] } | undefined)?.choices?.[0]?.message?.content;

/** A small JPEG copy of a photo as a data URL, longest side `side` px, for sending to an AI model.
 *  Undefined when the browser can't read the image (HEIC on most desktops). */
export async function photoDataUrl(file: Blob, side = 1024, quality = 0.8): Promise<{ url: string; bytes: number; width: number; height: number } | undefined> {
  if (typeof createImageBitmap !== "function") return undefined;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return undefined;
  }
  try {
    const ratio = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
    canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
    const g = canvas.getContext("2d");
    if (!g) return undefined;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL("image/jpeg", quality);
    return { url, bytes: Math.round(((url.length - url.indexOf(",") - 1) * 3) / 4), width: canvas.width, height: canvas.height };
  } finally {
    bitmap.close();
  }
}
