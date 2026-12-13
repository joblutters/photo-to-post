// The "New post" page: make the photo smaller on the device, without any metadata, ask the AI for a
// draft, let the person edit it, and publish. Drawing the photo on a canvas and saving that as a new
// JPEG keeps only the pixels: no GPS, no camera details, no date. Safari then adds a small block of its
// own (see cleanJpeg), which is removed too. The server (functions/api/entry.js) checks all this again.
(() => {
  const MAX_SIDE = 2560; // the site needs about 1280 px; this leaves room and stays small (0.5 to 2 MB)
  const SMALL_SIDE = 768; // the copy the AI looks at, for the photo description
  const $ = (id) => document.getElementById(id);
  const sections = ["loading", "closed", "code-form", "form", "done"];
  const show = (id) => sections.forEach((s) => ($(s).hidden = s !== id));
  let photo = null; // { base64, previewUrl, small }
  let busy = false;
  let aiOn = false;

  const localToday = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  // Demo mode (?demo): no server, no AI, nothing is sent. For screenshots and for trying the page.
  const DEMO = new URLSearchParams(location.search).has("demo");
  async function demoApi(body) {
    await new Promise((resolve) => setTimeout(resolve, body && body.action === "write" ? 1200 : 400));
    if (!body) return { state: "ready", ai: true };
    if (body.action === "write") return { ok: true, title: "Demo title", text: "This is a demo answer. In the real page, Claude writes this from your notes.", photoAlt: "Demo photo description" };
    if (body.action === "publish") return { ok: true, translation: "waiting for approval" };
    return { state: "ready", ai: true };
  }

  async function api(body) {
    if (DEMO) return demoApi(body);
    const init = body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {};
    let response;
    try {
      response = await fetch("/api/entry", { ...init, credentials: "same-origin", cache: "no-store" });
    } catch {
      return { error: "No connection. Please try again." };
    }
    try {
      return await response.json();
    } catch {
      return { error: "Something went wrong. Please try again." };
    }
  }

  function applyState(data) {
    if (data.state === "closed" || data.state === "not-set-up") {
      $("closed-text").textContent = data.state === "closed" ? "This page is closed right now." : "This page is not set up yet.";
      show("closed");
      return true;
    }
    if (data.state === "code") {
      show("code-form");
      $("code").focus();
      return true;
    }
    return false;
  }

  // ---------- Photo: open, turn upright, shrink, save as a clean JPEG ----------

  function canvasOf(width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  const toBlob = (canvas, quality) => new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));

  // Keep only what is needed to show the photo: JFIF (APP0), the colour profile (APP2) and the Adobe
  // colour marker (APP14). Everything else in the header (EXIF/XMP, IPTC, comments) is dropped.
  async function cleanJpeg(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const fail = () => new Error("The photo could not be prepared. Please try another photo.");
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw fail();
    const keep = [bytes.subarray(0, 2)];
    let i = 2;
    while (i + 4 <= bytes.length) {
      if (bytes[i] !== 0xff) throw fail();
      const marker = bytes[i + 1];
      if (marker === 0xda) break; // start of the image data: keep the rest as it is
      const end = i + 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
      const isMetadata = (marker >= 0xe1 && marker <= 0xef && marker !== 0xe2 && marker !== 0xee) || marker === 0xfe;
      if (!isMetadata) keep.push(bytes.subarray(i, end));
      i = end;
    }
    if (i + 4 > bytes.length) throw fail();
    keep.push(bytes.subarray(i));
    return new Blob(keep, { type: "image/jpeg" });
  }

  const toBase64 = (blob) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("The photo could not be read. Please try again."));
      reader.readAsDataURL(blob);
    });

  async function shrink(file) {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.src = url;
    try {
      try {
        await img.decode(); // browsers turn the photo upright here (EXIF orientation)
      } catch {
        throw new Error("This photo can't be opened here. Please choose another photo, or a JPG.");
      }
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
      const out = canvasOf(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
      const ctx = out.getContext("2d");
      ctx.fillStyle = "#ffffff"; // transparent PNGs get a white background
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, out.width, out.height);
      let blob = await toBlob(out, 0.85);
      if (blob && blob.size > 2.5 * 1024 * 1024) blob = await toBlob(out, 0.75);
      if (!blob) throw new Error("The photo could not be made smaller. Please try another photo.");
      blob = await cleanJpeg(blob);
      // A small copy for the AI, made the same clean way. If it fails, the AI works without it.
      let small = "";
      try {
        const k = Math.min(1, SMALL_SIDE / Math.max(out.width, out.height));
        const mini = canvasOf(Math.max(1, Math.round(out.width * k)), Math.max(1, Math.round(out.height * k)));
        mini.getContext("2d").drawImage(out, 0, 0, mini.width, mini.height);
        const miniBlob = await toBlob(mini, 0.7);
        if (miniBlob) small = await toBase64(await cleanJpeg(miniBlob));
      } catch {}
      return { base64: await toBase64(blob), previewUrl: URL.createObjectURL(blob), small };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function onPhotoChosen() {
    const file = $("photo").files[0];
    if (!file) return;
    $("form-error").textContent = "";
    $("photo-note").textContent = "One moment…";
    $("preview").hidden = true;
    if (photo) URL.revokeObjectURL(photo.previewUrl);
    photo = null;
    try {
      photo = await shrink(file);
      $("preview").src = photo.previewUrl;
      $("preview").hidden = false;
      $("photo-note").textContent = "Ready. The location and camera data are gone.";
    } catch (error) {
      $("photo-note").textContent = "";
      $("form-error").textContent = error.message;
    }
  }

  // ---------- Write it, publish ----------

  async function onWrite() {
    if (busy) return;
    const error = $("write-error");
    error.textContent = "";
    const notes = $("notes").value.trim();
    if (notes.length < 3) {
      error.textContent = "Please write a few words first.";
      $("notes").focus();
      return;
    }
    busy = true;
    $("write").disabled = true;
    $("write").textContent = "Writing…";
    const data = await api({ action: "write", notes, photo: photo ? photo.small : "" });
    busy = false;
    $("write").disabled = false;
    $("write").textContent = "Write it again";
    if (data.ok) {
      $("title").value = data.title || "";
      $("text").value = data.text || "";
      $("photoAlt").value = data.photoAlt || "";
      $("text").focus();
      return;
    }
    if (applyState(data)) return;
    error.textContent = data.error || "Something went wrong. Please try again.";
  }

  async function onSubmit(event) {
    event.preventDefault();
    if (busy) return;
    const error = $("form-error");
    error.textContent = "";
    if (!photo) {
      error.textContent = "Please choose a photo.";
      return;
    }
    const body = { action: "publish", photo: photo.base64 };
    for (const id of ["date", "title", "text", "photoAlt"]) {
      const value = $(id).value.trim();
      if (!value) {
        error.textContent = "Please fill in every field.";
        $(id).focus();
        return;
      }
      body[id] = value;
    }
    busy = true;
    $("publish").disabled = true;
    $("publish").textContent = "Sending…";
    const data = await api(body);
    busy = false;
    $("publish").disabled = false;
    $("publish").textContent = "Publish";
    if (data.ok) {
      $("done-text").textContent =
        "The site rebuilds in about a minute." + (data.translation === "waiting for approval" ? " The translation waits for approval." : "");
      show("done");
      return;
    }
    if (applyState(data)) {
      $("code-form").querySelector(".error").textContent = data.error || "";
      return;
    }
    error.textContent = data.error || "Something went wrong. Please try again.";
  }

  async function onCode(event) {
    event.preventDefault();
    const error = event.target.querySelector(".error");
    error.textContent = "";
    const data = await api({ action: "code", code: $("code").value });
    if (data.state === "ready") {
      $("code").value = "";
      aiOn = data.ai === true;
      $("write-box").hidden = !aiOn;
      show("form");
      return;
    }
    if (data.state !== "code" && applyState(data)) return;
    error.textContent = data.error || "Something went wrong. Please try again.";
  }

  function reset() {
    $("form").reset();
    $("date").value = localToday();
    $("write").textContent = "Write it";
    if (photo) URL.revokeObjectURL(photo.previewUrl);
    photo = null;
    $("preview").hidden = true;
    $("photo-note").textContent = "The photo is made smaller and the location is removed before it is sent.";
    show("form");
  }

  async function start() {
    $("date").value = localToday();
    $("photo").addEventListener("change", onPhotoChosen);
    $("form").addEventListener("submit", onSubmit);
    $("code-form").addEventListener("submit", onCode);
    $("again").addEventListener("click", reset);
    $("write").addEventListener("click", onWrite);
    const data = await api();
    if (applyState(data)) return;
    if (data.state === "ready") {
      aiOn = data.ai === true;
      $("write-box").hidden = !aiOn;
      show("form");
    } else {
      $("closed-text").textContent = data.error || "Something went wrong. Please try again later.";
      show("closed");
    }
  }

  start();
})();
