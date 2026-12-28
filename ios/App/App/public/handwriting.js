// Editable vector ink, stored with the existing record state. No OCR or dependencies.
window.createFlightHandwriting = function ({ getState, persist, hidePhrases, stampRow }) {
  const dialog = document.querySelector("#handwritingEditor");
  const canvas = document.querySelector("#handwritingCanvas");
  const vhfCanvas = document.querySelector("#handwritingVhfCanvas");
  const vhfPane = document.querySelector("#handwritingVhfPane");
  const vhfStage = document.querySelector("#handwritingVhfStage");
  const vhfLocked = document.querySelector("#handwritingVhfLocked");
  const vhfLockedValue = document.querySelector("#handwritingVhfLockedValue");
  const vhfLockedHint = document.querySelector("#handwritingVhfLockedHint");
  const noteLabel = document.querySelector("#handwritingNoteLabel");
  const noteStage = document.querySelector("#handwritingNoteStage");
  const workspace = dialog.querySelector(".handwriting-workspace");
  const undo = document.querySelector("#undoHandwriting");
  const clear = document.querySelector("#clearHandwriting");
  const clearVhf = document.querySelector("#clearVhfHandwriting");
  const status = document.querySelector("#handwritingStatus");
  const entries = [];
  const WIDTH = 1200, HEIGHT = 360;
  const VHF_FALLBACK = [260, 160];
  let active = null, activeSize = null, activeVhf = null, activeVhfSize = null;
  let drawing = null, undoStack = [], frame = 0;
  const inkButtons = new Map();
  let buttonTap = null, lastButtonGesture = null;
  const nativeModal = typeof dialog.showModal === "function" && typeof dialog.close === "function";
  let overlay = null, hiddenSiblings = [];

  function editorIsOpen() { return dialog.hasAttribute("open"); }
  function editorButtons() {
    return [...dialog.querySelectorAll("button:not([disabled])")].filter(button => button.getClientRects().length);
  }
  function showEditor() {
    if (nativeModal) { dialog.showModal(); return; }
    // iPadOS 15.0–15.3 has no HTMLDialogElement modal implementation.
    // Keep the same editor and vector canvas in an explicit modal overlay.
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.className = "handwriting-overlay";
      overlay.hidden = true;
      dialog.classList.add("handwriting-dialog-fallback");
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      overlay.append(dialog); document.body.append(overlay);
      overlay.addEventListener("touchmove", event => {
        if (event.target === overlay) event.preventDefault();
      }, { passive: false });
    }
    hiddenSiblings = [...document.body.children].filter(element => element !== overlay).map(element => {
      const old = { element, ariaHidden: element.getAttribute("aria-hidden"), inert: element.getAttribute("inert") };
      element.setAttribute("aria-hidden", "true"); element.setAttribute("inert", "");
      return old;
    });
    dialog.setAttribute("open", ""); overlay.hidden = false;
    document.querySelector("#collapseHandwriting").focus({ preventScroll: true });
  }
  function closeEditor() {
    if (nativeModal) { dialog.close(); return; }
    overlay.hidden = true; dialog.removeAttribute("open");
    for (const { element, ariaHidden, inert } of hiddenSiblings) {
      if (ariaHidden === null) element.removeAttribute("aria-hidden"); else element.setAttribute("aria-hidden", ariaHidden);
      if (inert === null) element.removeAttribute("inert"); else element.setAttribute("inert", inert);
    }
    hiddenSiblings = [];
  }
  if (!nativeModal) {
    // Older WebKit also lacks inert. The overlay intercepts touches; these
    // handlers keep keyboard and assistive focus inside until explicit close.
    document.addEventListener("focusin", event => {
      if (editorIsOpen() && !dialog.contains(event.target)) {
        document.querySelector("#collapseHandwriting").focus({ preventScroll: true });
      }
    }, true);
    document.addEventListener("keydown", event => {
      if (!editorIsOpen()) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); }
      if (event.key !== "Tab") return;
      const buttons = editorButtons(), index = buttons.indexOf(document.activeElement);
      if (!buttons.length) { event.preventDefault(); return; }
      if (index === -1 || (event.shiftKey ? index === 0 : index === buttons.length - 1)) {
        event.preventDefault(); (event.shiftKey ? buttons[buttons.length - 1] : buttons[0]).focus();
      }
    }, true);
  }

  function data() { return getState().handwriting; }
  function page(create = false) {
    const state = getState();
    if (!state.handwriting && create) state.handwriting = { version: 1, pages: [] };
    if (data()?.version !== 1 || !Array.isArray(data().pages)) return null;
    if (!data().pages[state.currentPage] && create) data().pages[state.currentPage] = {};
    return data().pages[state.currentPage] || null;
  }
  function valid(cell) {
    return cell && (!Object.prototype.hasOwnProperty.call(cell, "canvasSize") ||
      (Array.isArray(cell.canvasSize) && cell.canvasSize.length === 2 &&
        cell.canvasSize.every(n => Number.isFinite(n) && n > 0 && n <= 24000))) &&
      Array.isArray(cell.strokes) && cell.strokes.length <= 512 &&
      cell.strokes.every(stroke => Array.isArray(stroke) && stroke.length > 0 && stroke.length <= 8192 &&
        stroke.every(p => Array.isArray(p) && p.length === 2 && p.every(n => Number.isFinite(n) && n >= 0 && n <= 1)));
  }
  function cell(entry) { return page()?.[entry.key]; }
  function blocked(entry) {
    return Boolean(data() && (data().version !== 1 || !Array.isArray(data().pages))) ||
      Boolean(page() && (typeof page() !== "object" || Array.isArray(page()))) ||
      Boolean(cell(entry) && !valid(cell(entry)));
  }
  function strokes(entry) { return valid(cell(entry)) ? cell(entry).strokes : []; }
  function storedSize(entry) { return cell(entry)?.canvasSize || (entry.isVhf ? VHF_FALLBACK : [WIDTH, HEIGHT]); }
  function isVhfLocked(entry) {
    return Boolean(entry && (entry.input.value.length > 0 || blocked(entry)));
  }
  function previewRect(entry) {
    // Empty previews are hidden, but remain absolutely positioned when shown.
    const hidden = entry.preview.hidden;
    entry.preview.hidden = false;
    const rect = entry.preview.getBoundingClientRect();
    entry.preview.hidden = hidden;
    return rect;
  }
  function newSize(entry) {
    const rect = previewRect(entry);
    const padding = Math.min(2, rect.width / 4, rect.height / 4);
    const width = rect.width - padding * 2, height = rect.height - padding * 2;
    if (entry.isVhf) {
      if (width <= 0 || height <= 0) return VHF_FALLBACK.slice();
      // Match the paired note cell's vertical logical scale so both canvases
      // draw with identical stroke weight and point sampling density.
      const noteSize = entry.note ? newSize(entry.note) : [WIDTH, HEIGHT];
      const logicalHeight = noteSize[1];
      return [Math.max(1, Math.min(24000, logicalHeight * width / height)), logicalHeight];
    }
    return width > 0 && height > 0 ? [WIDTH, Math.max(1, Math.min(24000, WIDTH * height / width))] : [WIDTH, HEIGHT];
  }
  function snapshot(entry) {
    const value = cell(entry);
    return value ? { ...value, strokes: strokes(entry).slice(),
      ...(value.canvasSize ? { canvasSize: value.canvasSize.slice() } : {}) } : null;
  }
  function remember(entry) {
    undoStack.push({ entry, value: snapshot(entry) });
    if (undoStack.length > 50) undoStack.shift();
  }
  function drawInk(ctx, ink, size) {
    ctx.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue("--ink").trim();
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = 4; ctx.lineCap = "round"; ctx.lineJoin = "round";
    for (const stroke of ink) {
      if (stroke.length === 1) {
        ctx.beginPath(); ctx.arc(stroke[0][0] * size[0], stroke[0][1] * size[1], 2, 0, Math.PI * 2); ctx.fill();
      } else {
        ctx.beginPath();
        stroke.forEach(([x, y], i) => i ? ctx.lineTo(x * size[0], y * size[1]) : ctx.moveTo(x * size[0], y * size[1]));
        ctx.stroke();
      }
    }
  }
  function paint(target, ink, size) {
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 3);
    target.width = Math.max(1, Math.round(rect.width * ratio));
    target.height = Math.max(1, Math.round(rect.height * ratio));
    const ctx = target.getContext("2d");
    ctx.setTransform(target.width / size[0], 0, 0, target.height / size[1], 0, 0);
    drawInk(ctx, ink, size);
  }
  function syncVhfPane() {
    const dual = Boolean(activeVhf);
    vhfPane.hidden = !dual;
    clearVhf.hidden = !dual;
    noteLabel.hidden = !dual;
    clear.textContent = dual ? "清空记录" : "清空笔迹";
    if (!dual) return;
    const locked = isVhfLocked(activeVhf);
    vhfCanvas.hidden = locked;
    vhfLocked.hidden = !locked;
    if (locked) {
      if (blocked(activeVhf)) {
        vhfLockedValue.textContent = "格式暂不支持";
        vhfLockedHint.textContent = "原数据已保留";
      } else {
        vhfLockedValue.textContent = activeVhf.input.value;
        vhfLockedHint.textContent = "已有文字，清空后可手写";
      }
    }
  }
  function layoutEditor() {
    if (!active || !editorIsOpen()) return;
    const style = getComputedStyle(dialog);
    const vertical = element => {
      if (!element || element.hidden) return 0;
      const rect = element.getBoundingClientRect(), css = getComputedStyle(element);
      return rect.height ? rect.height + parseFloat(css.marginTop) + parseFloat(css.marginBottom) : 0;
    };
    const width = dialog.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const availableHeight = Math.max(32, (window.visualViewport?.height || innerHeight) - 32 -
      parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) -
      vertical(dialog.querySelector(".handwriting-header")) - vertical(dialog.querySelector(".handwriting-tools")) -
      vertical(noteLabel) - vertical(status));
    if (activeVhf) {
      const gap = parseFloat(getComputedStyle(workspace).columnGap || getComputedStyle(workspace).gap) || 12;
      const vhfAspect = activeVhfSize[0] / activeVhfSize[1];
      const noteAspect = activeSize[0] / activeSize[1];
      const displayHeight = Math.max(24, Math.min(availableHeight, (width - gap) / (vhfAspect + noteAspect)));
      const vhfWidth = displayHeight * vhfAspect;
      const noteWidth = displayHeight * noteAspect;
      vhfStage.style.width = `${vhfWidth}px`;
      vhfStage.style.height = `${displayHeight}px`;
      vhfCanvas.style.width = `${vhfWidth}px`;
      vhfCanvas.style.height = `${displayHeight}px`;
      vhfCanvas.style.aspectRatio = `${activeVhfSize[0]} / ${activeVhfSize[1]}`;
      noteStage.style.width = `${noteWidth}px`;
      noteStage.style.height = `${displayHeight}px`;
      canvas.style.width = `${noteWidth}px`;
      canvas.style.height = `${displayHeight}px`;
      canvas.style.aspectRatio = `${activeSize[0]} / ${activeSize[1]}`;
      return;
    }
    vhfStage.style.width = "";
    vhfStage.style.height = "";
    noteStage.style.width = "";
    noteStage.style.height = "";
    const aspect = activeSize[0] / activeSize[1];
    const displayWidth = Math.min(width, availableHeight * aspect);
    canvas.style.width = `${displayWidth}px`;
    canvas.style.height = `${displayWidth / aspect}px`;
    canvas.style.aspectRatio = `${activeSize[0]} / ${activeSize[1]}`;
  }
  function paintPreview(entry, ink) {
    const target = entry.preview;
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 3);
    target.width = Math.max(1, Math.round(rect.width * ratio));
    target.height = Math.max(1, Math.round(rect.height * ratio));
    const ctx = target.getContext("2d");
    if (!ink.length) return;
    // The complete frame (including its empty space) scales uniformly. New
    // frames match the target cell. Legacy/resized frames keep their original
    // geometry with necessary right/bottom whitespace; never crop ink bounds.
    const size = storedSize(entry);
    const paddingX = Math.min(rect.width / 4, Math.max(2, rect.width * 2 / (size[0] + 4)));
    const paddingY = Math.min(rect.height / 4, Math.max(2, rect.height * 2 / (size[1] + 4)));
    const scale = Math.min((rect.width - paddingX * 2) / size[0], (rect.height - paddingY * 2) / size[1]);
    const ratioX = target.width / rect.width, ratioY = target.height / rect.height;
    ctx.setTransform(ratioX * scale, 0, 0, ratioY * scale, ratioX * paddingX, ratioY * paddingY);
    drawInk(ctx, ink, size);
  }
  function renderEntry(entry) {
    const ink = strokes(entry);
    const unsupported = blocked(entry);
    const hasInk = ink.length > 0 || unsupported;
    entry.input.readOnly = hasInk;
    entry.input.hidden = hasInk;
    entry.preview.hidden = !hasInk;
    entry.wrap.classList.toggle("has-handwriting", hasInk);
    if (entry.button) {
      entry.button.disabled = entry.input.value.length > 0 || unsupported;
      entry.button.title = unsupported ? "笔迹格式暂不支持，原数据已保留" :
        entry.input.value.length ? "已有文字，清空后可手写" : `${entry.name} · 展开手写`;
      entry.button.setAttribute("aria-label", entry.button.title);
    }
    entry.preview.setAttribute("aria-label", `${entry.name}的笔迹`);
    if (hasInk) paintPreview(entry, ink);
  }
  function render() { entries.forEach(renderEntry); }
  function saveInk() {
    // Save every stroke as before, silently. Only actionable failures belong in
    // the editor: toggling a normal pending paragraph re-centers this dialog.
    const entry = active;
    function failure(message) {
      if (active !== entry || !editorIsOpen()) return;
      status.textContent = message;
      status.dataset.storageMessage = "1";
    }
    function settled(ok) {
      if (active !== entry || !editorIsOpen()) return;
      const current = window.flightStorage?.state?.();
      if (ok === false || current?.error) {
        failure("笔迹尚未保存。当前笔迹仍在页面中，请保留页面并导出恢复备份。");
      } else if (!current?.pending && status.dataset.storageMessage) {
        status.textContent = "";
        delete status.dataset.storageMessage;
      }
    }
    try {
      const saved = persist();
      if (saved?.then) saved.then(settled, () => failure("笔迹尚未保存，请保留页面并导出恢复备份。"));
      else settled(saved);
      return saved !== false;
    }
    catch {
      failure("笔迹尚未保存：本机存储不可用或空间不足。请保留此窗口，恢复空间后再保存。");
      return false;
    }
  }
  function repaint() {
    if (!active) return;
    syncVhfPane();
    paint(canvas, strokes(active), activeSize);
    if (activeVhf && !isVhfLocked(activeVhf)) paint(vhfCanvas, strokes(activeVhf), activeVhfSize);
    undo.disabled = !undoStack.length;
    clear.disabled = !strokes(active).length;
    clearVhf.disabled = !activeVhf || isVhfLocked(activeVhf) || !strokes(activeVhf).length;
  }
  function requestPaint() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; repaint(); });
  }
  function finish() {
    if (!drawing) return;
    const { id, canvas: targetCanvas } = drawing;
    drawing = null;
    if (targetCanvas.hasPointerCapture?.(id)) targetCanvas.releasePointerCapture(id);
    saveInk(); repaint();
  }
  function open(entry) {
    if (editorIsOpen() || entry.input.value.length || blocked(entry)) return;
    hidePhrases(); document.activeElement?.blur();
    active = entry;
    activeVhf = entry.vhf || null;
    activeSize = strokes(entry).length ? storedSize(entry).slice() : newSize(entry);
    activeVhfSize = activeVhf ? (strokes(activeVhf).length ? storedSize(activeVhf).slice() : newSize(activeVhf)) : null;
    undoStack = []; status.textContent = "";
    document.querySelector("#handwritingTitle").textContent = entry.name;
    dialog.classList.toggle("handwriting-dual", Boolean(activeVhf));
    syncVhfPane();
    document.body.classList.add("handwriting-open");
    showEditor(); layoutEditor(); repaint();
  }
  function add(input, key, name, existingWrap) {
    let wrap = existingWrap;
    if (!wrap) {
      wrap = document.createElement("div");
      input.before(wrap); wrap.append(input);
    }
    wrap.classList.add("handwriting-cell");
    if (!input.hasAttribute("aria-label")) input.setAttribute("aria-label", name);
    const preview = document.createElement("canvas");
    preview.setAttribute("role", "img");
    preview.width = WIDTH; preview.height = HEIGHT; preview.className = "handwriting-preview"; preview.hidden = true;
    const button = document.createElement("button");
    button.type = "button"; button.className = "handwriting-entry"; button.textContent = "↗"; button.dataset.inkKey = key;
    const entry = { input, key, name, wrap, preview, button, isVhf: false };
    wrap.append(preview, button); entries.push(entry);
    inkButtons.set(button, () => open(entry));
    input.addEventListener("input", () => renderEntry(entry));
    input.addEventListener("beforeinput", event => { if (strokes(entry).length || blocked(entry)) event.preventDefault(); });
    return entry;
  }
  function addVhf(input, key, name, wrap) {
    wrap.classList.add("handwriting-vhf-cell");
    if (!input.hasAttribute("aria-label")) input.setAttribute("aria-label", name);
    const preview = document.createElement("canvas");
    preview.setAttribute("role", "img");
    preview.width = VHF_FALLBACK[0]; preview.height = VHF_FALLBACK[1];
    preview.className = "handwriting-vhf-preview";
    preview.dataset.vhfInkKey = key;
    preview.hidden = true;
    const entry = { input, key, name, wrap, preview, button: null, isVhf: true };
    wrap.append(preview); entries.push(entry);
    wrap.addEventListener("pointerdown", event => {
      if (strokes(entry).length || blocked(entry)) event.preventDefault();
    });
    wrap.addEventListener("click", event => {
      if (strokes(entry).length || blocked(entry)) event.preventDefault();
    });
    input.addEventListener("focus", () => {
      if (strokes(entry).length || blocked(entry)) input.blur();
    });
    input.addEventListener("input", () => renderEntry(entry));
    input.addEventListener("beforeinput", event => { if (strokes(entry).length || blocked(entry)) event.preventDefault(); });
    return entry;
  }
  document.querySelectorAll(".comm-row").forEach(row => {
    const i = Number(row.dataset.index);
    const vhfEntry = addVhf(row.querySelector(".vhf-rest"), `vhf-rest-${i}`, `第 ${i + 1} 行 / 联络对象`, row.querySelector(".vhf-field"));
    const noteEntry = add(row.querySelector(".comm-note"), `comm-note-${i}`, `第 ${i + 1} 行 / 联络记录`, row.querySelector(".comm-record"));
    noteEntry.vhf = vhfEntry;
    vhfEntry.note = noteEntry;
  });
  const todoEntry = add(document.querySelector("#todo"), "todo", "备注");
  todoEntry.wrap.classList.add("handwriting-notes");
  // Watch the cell, not its canvas: bitmap resizing must not change the layout.
  let previewFrame = 0;
  const previewObserver = new ResizeObserver(() => {
    if (!previewFrame) previewFrame = requestAnimationFrame(() => {
      previewFrame = 0;
      entries.forEach(entry => { if (!entry.preview.hidden) paintPreview(entry, strokes(entry)); });
    });
  });
  entries.forEach(entry => previewObserver.observe(entry.wrap));

  function contains(button, x, y) {
    const rect = button.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }
  function hitButton(event) {
    // Pointer capture can change event.target, but must not reach controls
    // covered by a toolbar or another visible surface.
    const button = document.elementFromPoint(event.clientX, event.clientY)?.closest("button");
    return inkButtons.has(button) && !button.disabled && dialog.contains(button) === editorIsOpen() &&
      contains(button, event.clientX, event.clientY) ? button : null;
  }
  function releaseTap(tap) {
    if (tap.button.hasPointerCapture?.(tap.id)) tap.button.releasePointerCapture(tap.id);
  }
  // Pencil may omit compatibility click, or WKWebView may retarget to a captured
  // canvas. Resolve only these controls by actual coordinates before drawing.
  document.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0) return;
    lastButtonGesture = null;
    const button = hitButton(event);
    if (!button || buttonTap) return;
    finish();
    event.preventDefault(); event.stopImmediatePropagation();
    buttonTap = { button, id: event.pointerId, x: event.clientX, y: event.clientY, cancelled: false };
    try { button.setPointerCapture(event.pointerId); } catch { /* Synthetic accessibility/test pointer. */ }
  }, true);
  document.addEventListener("pointermove", event => {
    if (!buttonTap || buttonTap.id !== event.pointerId) return;
    if (!contains(buttonTap.button, event.clientX, event.clientY) || Math.hypot(event.clientX - buttonTap.x, event.clientY - buttonTap.y) > 12) buttonTap.cancelled = true;
    event.preventDefault(); event.stopImmediatePropagation();
  }, { capture: true, passive: false });
  document.addEventListener("pointerup", event => {
    if (!buttonTap || buttonTap.id !== event.pointerId) return;
    const tap = buttonTap; buttonTap = null;
    releaseTap(tap);
    event.preventDefault(); event.stopImmediatePropagation();
    // Suppress the ensuing compatibility click even if saving closes the
    // dialog, so it cannot land on an unrelated control behind the modal.
    lastButtonGesture = { ...tap, at: performance.now(), x: event.clientX, y: event.clientY };
    if (!tap.cancelled && !tap.button.disabled && contains(tap.button, event.clientX, event.clientY)) inkButtons.get(tap.button)();
  }, true);
  document.addEventListener("pointercancel", event => {
    if (!buttonTap || buttonTap.id !== event.pointerId) return;
    const tap = buttonTap; buttonTap = null; releaseTap(tap);
    lastButtonGesture = { ...tap, at: performance.now() };
    event.stopImmediatePropagation();
  }, true);
  document.addEventListener("lostpointercapture", event => {
    if (buttonTap?.id !== event.pointerId) return;
    const tap = buttonTap; buttonTap = null;
    lastButtonGesture = { ...tap, at: performance.now() };
  }, true);
  document.addEventListener("touchend", event => {
    const touch = event.changedTouches?.[0];
    if (!touch) return;
    const recent = lastButtonGesture && performance.now() - lastButtonGesture.at < 100 &&
      Math.hypot(touch.clientX - lastButtonGesture.x, touch.clientY - lastButtonGesture.y) < 24;
    if (buttonTap || recent) event.preventDefault();
  }, { capture: true, passive: false });
  document.addEventListener("click", event => {
    const last = lastButtonGesture;
    const pointerClick = event.detail !== 0 || Boolean(event.pointerType);
    if (last && pointerClick && performance.now() - last.at < 1000 &&
        (event.target === last.button || last.button.contains(event.target) || Math.hypot(event.clientX - last.x, event.clientY - last.y) < 18)) {
      event.preventDefault(); event.stopImmediatePropagation(); return;
    }
    const button = event.target.closest?.("button");
    if (!inkButtons.has(button) || button.disabled || dialog.contains(button) !== editorIsOpen()) return;
    event.preventDefault(); event.stopImmediatePropagation(); inkButtons.get(button)();
  }, true);

  function point(event, bounds) {
    return [Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
      Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height))];
  }
  dialog.addEventListener("pointerdown", event => {
    if (!active || drawing || buttonTap || event.button !== 0 || !event.isPrimary) return;
    let targetCanvas = event.target;
    // WKWebView can deliver a bottom-edge press to the dialog or a pane.
    // Recover only an actual canvas at the contact point, never a gap or toolbar.
    if (targetCanvas !== canvas && targetCanvas !== vhfCanvas) {
      if (targetCanvas !== dialog && !workspace.contains(targetCanvas)) return;
      targetCanvas = document.elementFromPoint(event.clientX, event.clientY);
      if (targetCanvas !== canvas && targetCanvas !== vhfCanvas) return;
    }
    const isVhf = targetCanvas === vhfCanvas;
    if (isVhf && (!activeVhf || isVhfLocked(activeVhf))) return;
    const entry = isVhf ? activeVhf : active;
    const size = isVhf ? activeVhfSize : activeSize;
    event.preventDefault();
    const bounds = targetCanvas.getBoundingClientRect();
    // WKWebView may deliver a captured pointer to the canvas after modal layout
    // changes, even when the contact is over a toolbar button. Never turn that
    // contact into a clamped edge dot (which would consume the next Undo).
    if (event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top || event.clientY > bounds.bottom) return;
    if (strokes(entry).length >= 512) { status.textContent = "本格笔划较多，请撤销或清理后继续。"; return; }
    const target = page(true);
    if (!target) return;
    const ink = strokes(entry);
    remember(entry);
    const stroke = [point(event, bounds)];
    target[entry.key] = { ...cell(entry), strokes: [...ink, stroke],
      ...(!ink.length ? { canvasSize: size.slice() } : {}) };
    drawing = { id: event.pointerId, bounds, stroke, canvas: targetCanvas, entry, size };
    try { targetCanvas.setPointerCapture(event.pointerId); } catch { /* Retargeted or synthetic pointer. */ }
    if (entry.input.matches(".comm-note")) stampRow(entry.input);
    repaint();
  });
  // Keep the entire stroke on its starting canvas even if pointer capture fails.
  dialog.addEventListener("pointermove", event => {
    if (!drawing || drawing.id !== event.pointerId) return;
    event.preventDefault();
    const events = event.getCoalescedEvents?.();
    for (const sample of events?.length ? events : [event]) {
      const p = point(sample, drawing.bounds), last = drawing.stroke[drawing.stroke.length - 1];
      if (Math.hypot((p[0] - last[0]) * drawing.size[0], (p[1] - last[1]) * drawing.size[1]) > 0.6) drawing.stroke.push(p);
      if (drawing.stroke.length >= 8192) { finish(); break; }
    }
    requestPaint();
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    dialog.addEventListener(type, event => {
      if (!drawing || drawing.id !== event.pointerId) return;
      if (type !== "lostpointercapture" || event.target === drawing.canvas) finish();
    });
  }

  // The top-layer modal makes the underlying app inert. Backdrop taps never close it.
  dialog.addEventListener("cancel", event => event.preventDefault());
  dialog.addEventListener("touchmove", event => {
    if (event.target === canvas || event.target === vhfCanvas || drawing) event.preventDefault();
  }, { passive: false });
  inkButtons.set(undo, () => {
    finish();
    if (!undoStack.length) return;
    const { entry, value } = undoStack.pop();
    if (value) page(true)[entry.key] = value; else delete page(true)[entry.key];
    if (entry === active) activeSize = strokes(active).length ? storedSize(active).slice() : newSize(active);
    if (entry === activeVhf) activeVhfSize = strokes(activeVhf).length ? storedSize(activeVhf).slice() : newSize(activeVhf);
    saveInk(); layoutEditor(); repaint();
  });
  inkButtons.set(clear, () => {
    finish();
    if (!strokes(active).length) return;
    remember(active);
    page(true)[active.key] = { ...cell(active), strokes: [] };
    activeSize = newSize(active);
    saveInk(); layoutEditor(); repaint();
  });
  inkButtons.set(clearVhf, () => {
    finish();
    if (!activeVhf || isVhfLocked(activeVhf) || !strokes(activeVhf).length) return;
    remember(activeVhf);
    page(true)[activeVhf.key] = { ...cell(activeVhf), strokes: [] };
    activeVhfSize = newSize(activeVhf);
    saveInk(); layoutEditor(); repaint();
  });
  inkButtons.set(document.querySelector("#collapseHandwriting"), () => {
    finish();
    if (!saveInk()) return;
    const button = active.button;
    closeEditor(); active = null; activeSize = null; activeVhf = null; activeVhfSize = null; undoStack = [];
    dialog.classList.remove("handwriting-dual");
    document.body.classList.remove("handwriting-open"); render();
    button.focus({ preventScroll: true });
  });
  const canvasObserver = new ResizeObserver(() => { if (editorIsOpen()) repaint(); });
  canvasObserver.observe(canvas);
  canvasObserver.observe(vhfCanvas);
  function resizeEditor() {
    if (!active || !editorIsOpen()) return;
    finish();
    if (!strokes(active).length) activeSize = newSize(active);
    if (activeVhf && !strokes(activeVhf).length) activeVhfSize = newSize(activeVhf);
    layoutEditor(); repaint();
  }
  window.addEventListener("resize", resizeEditor);
  window.visualViewport?.addEventListener("resize", resizeEditor);
  window.addEventListener("pagehide", finish);
  document.addEventListener("visibilitychange", () => { if (document.hidden) finish(); });
  return { render };
};
