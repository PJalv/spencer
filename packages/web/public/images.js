// Images in chats: pasting them into a composer, thumbnails on drafts and in the transcript, and a full-size viewer.
import { h, icon } from "./dom.js";
import { api } from "./api.js";
import { openModal } from "./modal.js";

const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp)$/i;
const EXT_BY_TYPE = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
/** The transfer preview endpoint answers images up to this size. */
const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;

/** Whether a file name looks like an image Spencer shows inline (the daemon checks the bytes). */
export function isImageName(name) {
  return IMAGE_NAME.test(String(name ?? ""));
}

function isImageFile(file) {
  return /^image\/(?:png|jpeg|gif|webp)$/i.test(file?.type ?? "") || isImageName(file?.name);
}

function stamp(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * The files to attach from a paste: none when the clipboard holds text (a paste from an office app can carry a
 * rendered picture of that text too; the text is what the person meant), else every file on it. A screenshot arrives
 * as a bare "image.png", so those get a dated name that tells pastes apart.
 */
export function pastedFiles(data, now = new Date()) {
  if (!data) return [];
  if ((data.getData?.("text/plain") ?? "").trim()) return [];
  const items = Array.from(data.items ?? []);
  const files = items.length
    ? items.filter((item) => item.kind === "file").map((item) => item.getAsFile()).filter(Boolean)
    : Array.from(data.files ?? []);
  const generic = files.filter((file) => !file.name || /^image\.\w+$/i.test(file.name));
  return files.map((file) => {
    if (!generic.includes(file)) return file;
    const ext = EXT_BY_TYPE[file.type?.toLowerCase()] ?? file.name?.split(".").pop()?.toLowerCase() ?? "png";
    const n = generic.length > 1 ? `-${generic.indexOf(file) + 1}` : "";
    return new File([file], `pasted-image-${stamp(now)}${n}.${ext}`, { type: file.type, lastModified: file.lastModified });
  });
}

/** Attach files pasted into `input` with `addFiles`; a plain-text paste is left alone. */
export function attachPastedFiles(input, addFiles) {
  input.addEventListener("paste", (e) => {
    const files = pastedFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  });
}

/** The icon for a draft chip: a thumbnail for an image, a file icon otherwise. */
export function draftIcon(draft) {
  if (!isImageFile(draft.file)) return icon("file", 16);
  draft.thumbUrl ??= URL.createObjectURL(draft.file);
  return h("img.draft-thumb", { src: draft.thumbUrl, alt: "" });
}

/** Free a draft's thumbnail once it is removed or sent. */
export function releaseDraftIcon(draft) {
  if (draft.thumbUrl) URL.revokeObjectURL(draft.thumbUrl);
  draft.thumbUrl = undefined;
}

/** Open an image at full size. */
export function openImage(src, name) {
  openModal({ title: name, wide: true, cls: "image-viewer", body: h("img.image-full", { src, alt: name }) });
}

/**
 * A thumbnail button for an image whose source may load later. While it loads, the box holds the largest size a
 * thumbnail can have, then shrinks to the image: a chat pinned to the bottom never gets pushed by a late image.
 * `src` is a source, or a promise of one; when there is none (null), `fallback()` takes its place.
 */
export function imageThumb(src, name, fallback) {
  if (src === null || src === undefined) return fallback?.() ?? null;
  const img = h("img", { alt: name, decoding: "async" });
  const box = h("button.image-thumb.loading", { type: "button", title: name, "aria-label": `Open image ${name}`, on: { click: () => img.getAttribute("src") && openImage(img.src, name) } }, img);
  const unavailable = () => {
    const alt = fallback?.();
    if (alt) box.replaceWith(alt);
    else box.remove();
  };
  img.addEventListener("load", () => box.classList.remove("loading"));
  img.addEventListener("error", unavailable);
  if (typeof src === "string") img.src = src;
  else src.then((value) => (value ? (img.src = value) : unavailable()));
  return box;
}

/** A source from cache when known (sync, so a re-render does not flash), else a promise of it. */
function cached(cache, key, load) {
  const hit = cache.get(key);
  if (hit && "value" in hit) return hit.value;
  if (hit) return hit.promise;
  const entry = {};
  entry.promise = load().then(
    (value) => (entry.value = value),
    () => (entry.value = null),
  );
  cache.set(key, entry);
  return entry.promise;
}

const ownerImages = new Map();
const dataUrl = (r) => `data:${r.mimeType};base64,${r.dataBase64}`;

/** The source of an owner attachment image (null when it is not an image or has expired). */
export function ownerImageSrc(id) {
  return cached(ownerImages, id, async () => dataUrl(await api.ownerAttachmentImage(id)));
}

/** Remember an image this browser attached, so the sent message shows it without asking the daemon. */
export function rememberOwnerImage(id, file) {
  if (!id || !isImageFile(file) || ownerImages.has(id)) return;
  ownerImages.set(id, { value: URL.createObjectURL(file) });
}

const transferImages = new Map();

/** Remember an image this browser sent, so its transfer card can show it without asking the daemon. */
export function rememberTransferImage(tid, file) {
  if (!tid || !isImageFile(file) || transferImages.has(tid)) return;
  transferImages.set(tid, { value: URL.createObjectURL(file) });
}

/**
 * The source for an image transfer's thumbnail: an image this browser sent, or a completed incoming image (read from
 * quarantine through the preview endpoint, which checks it). Undefined when there is nothing to show.
 */
export function transferImageSrc(t) {
  const known = transferImages.get(t.tid);
  if (known) return known.value ?? known.promise;
  if (!isImageName(t.name) || t.direction !== "in" || t.state !== "completed" || !t.path || !(t.size <= MAX_PREVIEW_BYTES)) return undefined;
  return cached(transferImages, t.tid, async () => {
    const r = await api.transferPreview(t.tid);
    return r.kind === "image" ? dataUrl(r) : null;
  });
}
