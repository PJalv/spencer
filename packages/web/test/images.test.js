import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
const browser = new Window();
Object.assign(globalThis, { window: browser, document: browser.document, Node: browser.Node, localStorage: browser.localStorage });
const { pastedFiles, attachPastedFiles, imageThumb, isImageName, transferImageSrc, rememberTransferImage } = await import("../public/images.js");
const { api } = await import("../public/api.js");

/** A clipboard as a paste event carries it. */
function clipboard({ text = "", files = [] } = {}) {
  return {
    getData: (type) => (type === "text/plain" ? text : ""),
    items: files.map((file) => ({ kind: "file", getAsFile: () => file })),
    files,
  };
}

const at = new Date(2026, 11, 3, 9, 5, 7);

test("a pasted screenshot gets a dated name; named files keep theirs", () => {
  const shot = new File(["png"], "image.png", { type: "image/png" });
  const named = new File(["pdf"], "report.pdf", { type: "application/pdf" });
  assert.deepEqual(pastedFiles(clipboard({ files: [shot] }), at).map((f) => f.name), ["pasted-image-20261203-090507.png"]);
  assert.deepEqual(pastedFiles(clipboard({ files: [named] }), at).map((f) => f.name), ["report.pdf"]);
  const two = pastedFiles(clipboard({ files: [shot, new File(["jpg"], "image.jpeg", { type: "image/jpeg" })] }), at);
  assert.deepEqual(two.map((f) => f.name), ["pasted-image-20261203-090507-1.png", "pasted-image-20261203-090507-2.jpg"]);
  assert.equal(two[0].type, "image/png");
});

test("a paste with text, or with no files, attaches nothing", () => {
  const shot = new File(["png"], "image.png", { type: "image/png" });
  assert.deepEqual(pastedFiles(clipboard({ text: "a table cell", files: [shot] })), []);
  assert.deepEqual(pastedFiles(clipboard({ text: "hello" })), []);
  assert.deepEqual(pastedFiles(null), []);
});

test("pasting an image into a composer attaches it and keeps it out of the text", () => {
  const input = document.createElement("textarea");
  const added = [];
  attachPastedFiles(input, (files) => added.push(...files));
  const imagePaste = new browser.Event("paste", { cancelable: true });
  Object.defineProperty(imagePaste, "clipboardData", { value: clipboard({ files: [new File(["png"], "image.png", { type: "image/png" })] }) });
  input.dispatchEvent(imagePaste);
  assert.equal(imagePaste.defaultPrevented, true);
  assert.equal(added.length, 1);
  assert.match(added[0].name, /^pasted-image-\d{8}-\d{6}\.png$/);

  const textPaste = new browser.Event("paste", { cancelable: true });
  Object.defineProperty(textPaste, "clipboardData", { value: clipboard({ text: "just words" }) });
  input.dispatchEvent(textPaste);
  assert.equal(textPaste.defaultPrevented, false, "text pastes go into the box as usual");
  assert.equal(added.length, 1);
});

test("a thumbnail shows a known image at once, and falls back when the image is unavailable", async () => {
  const ready = imageThumb("data:image/png;base64,AAAA", "a.png");
  assert.equal(ready.querySelector("img").getAttribute("src"), "data:image/png;base64,AAAA");
  assert.equal(imageThumb(null, "gone.png", () => document.createElement("span")).tagName, "SPAN");
  assert.equal(imageThumb(null, "gone.png"), null);

  assert.equal(imageThumb(undefined, "none.png"), null);

  const holder = document.createElement("div");
  let resolve;
  const late = imageThumb(new Promise((r) => (resolve = r)), "late.png", () => Object.assign(document.createElement("span"), { textContent: "late.png" }));
  holder.append(late);
  assert.ok(late.classList.contains("loading"), "holds its full size until the image loads");
  resolve(null);
  await new Promise((r) => setImmediate(r));
  assert.equal(holder.textContent, "late.png", "an unavailable image is replaced by its fallback");
});

test("transfer thumbnails: only completed incoming images are fetched; images this browser sent show directly", async () => {
  const calls = [];
  api.transferPreview = async (tid) => { calls.push(tid); return { kind: "image", mimeType: "image/png", dataBase64: "AAAA" }; };
  const base = { direction: "in", state: "completed", path: "/q/x", size: 10 };
  assert.equal(transferImageSrc({ ...base, tid: "t1", name: "notes.txt" }), undefined);
  assert.equal(transferImageSrc({ ...base, tid: "t2", name: "a.png", state: "offered" }), undefined, "not accepted yet");
  assert.equal(transferImageSrc({ ...base, tid: "t3", name: "a.png", direction: "out" }), undefined);
  assert.equal(transferImageSrc({ ...base, tid: "t4", name: "a.png", size: 11 * 1024 * 1024 }), undefined, "over the preview limit");
  assert.equal(await transferImageSrc({ ...base, tid: "t5", name: "a.png" }), "data:image/png;base64,AAAA");
  assert.equal(transferImageSrc({ ...base, tid: "t5", name: "a.png" }), "data:image/png;base64,AAAA", "cached, so a re-render does not flash");
  assert.deepEqual(calls, ["t5"]);

  globalThis.URL.createObjectURL ??= () => "blob:local";
  rememberTransferImage("t6", new File(["png"], "shot.png", { type: "image/png" }));
  assert.match(transferImageSrc({ tid: "t6", name: "shot.png", direction: "out", state: "offered" }), /^blob:/);
  assert.equal(isImageName("photo.JPG"), true);
  assert.equal(isImageName("diagram.svg"), false);
});
