/**
 * 视频字幕：把转写按句切开叠在视频上，并在各种观看状态下都保持可见。
 *
 *   页内        字幕层压在视频下方、原生控制条之上
 *   全屏        对包裹容器（而不是 <video>）全屏，字幕和工具条跟着进去；不支持时退化成网页全屏
 *   页内小窗    手动，或视频滚出视口且正在播放时自动浮到右下角，可拖动
 *   系统小窗    Document Picture-in-Picture：整个容器搬进置顶小窗，字幕不丢（仅 Chromium 系）
 *   原生全屏    Firefox / Safari 无视 nofullscreen 时，用原生文本轨道在全屏里出字幕
 *
 * 用法：VideoSubtitles.attach(videoEl)；VideoSubtitles.setSegments([{speaker,timeSec,text}])；
 *       换会议或重绘前 VideoSubtitles.detach()。同一时刻只服务一个主视频。
 */
(function () {
  "use strict";

  const LS_ON = "minutes_subtitle_on";
  const LS_SIZE = "minutes_subtitle_size";
  const LS_AUTO = "minutes_video_auto_mini";
  const SIZE_STEPS = [0.8, 1, 1.3, 1.7];
  const SIZE_LABELS = ["小", "中", "大", "特大"];
  const UI_IDLE_MS = 3000;
  const TICK_MS = 120;

  const ICON = {
    cc: "ri-closed-captioning-line",
    size: "ri-font-size-2",
    auto: "ri-pushpin-2-line",
    autoOn: "ri-pushpin-2-fill",
    mini: "ri-layout-bottom-2-line",
    miniExit: "ri-picture-in-picture-exit-line",
    pip: "ri-picture-in-picture-2-line",
    pipExit: "ri-picture-in-picture-exit-line",
    fs: "ri-fullscreen-line",
    fsExit: "ri-fullscreen-exit-line",
    grip: "ri-drag-move-2-line",
  };

  let S = null; // 当前挂载的状态；没有挂载时为 null
  let storedSegments = [];

  /* ---------- 偏好 ---------- */

  function readPref(key, fallback) {
    try {
      const value = localStorage.getItem(key);
      return value === null ? fallback : value;
    } catch {
      return fallback;
    }
  }

  function writePref(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* 隐私模式写不进去就算了，只是不记忆 */
    }
  }

  /* ---------- 切句与排时间 ---------- */

  const END_RE = /[。！？!?；;…]/;
  const SOFT_RE = /[，、：]/;
  const TRIM_RE = /^[\s，,、。；;：:]+|[\s，,、。；;：:]+$/g;

  /** 切成"原子"：句末标点结尾的算 end，逗号顿号结尾的只是软断点。 */
  function atomize(text) {
    const atoms = [];
    let buf = "";
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      const next = text[i + 1];
      const spaceNext = next === undefined || next === " ";
      buf += ch;
      const isEnd = END_RE.test(ch) || (ch === "." && spaceNext);
      // 连续的 ？！… 当作一个句末，别把标点单独切出去
      if (isEnd && !(next !== undefined && END_RE.test(next))) {
        atoms.push({ text: buf, end: true });
        buf = "";
      } else if (!isEnd && (SOFT_RE.test(ch) || ((ch === "," || ch === ":") && spaceNext))) {
        atoms.push({ text: buf, end: false });
        buf = "";
      }
    }
    if (buf) atoms.push({ text: buf, end: true });
    return atoms;
  }

  function hardCut(piece, maxLen) {
    const space = piece.lastIndexOf(" ", maxLen);
    return space > maxLen * 0.5 ? space + 1 : maxLen;
  }

  /** 把一段话切成适合做字幕的短句：中文约 32 字、英文约 68 字一条。 */
  function splitCaption(text) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return [];
    const cjk = (clean.match(/[\u3400-\u9fff]/g) || []).length;
    const maxLen = cjk >= clean.length * 0.3 ? 32 : 68;
    const minLen = Math.round(maxLen * 0.25);

    const chunks = [];
    let cur = "";
    const flush = () => {
      const shown = cur.replace(TRIM_RE, "");
      if (shown) chunks.push(shown);
      cur = "";
    };

    atomize(clean).forEach((atom) => {
      let piece = atom.text;
      while (piece.length > maxLen) {
        flush();
        const cut = hardCut(piece, maxLen);
        cur = piece.slice(0, cut);
        flush();
        piece = piece.slice(cut);
      }
      if (cur && cur.length + piece.length > maxLen) flush();
      cur += piece;
      if (atom.end && cur.length >= minLen) flush();
    });
    flush();
    return chunks;
  }

  /**
   * 转写只有每段的起点，没有句子级时间，所以：
   * 段内按字数比例分配到"起点 → 下一段起点"之间；停顿很长时用 cap 封顶，避免字幕赖着不走。
   */
  function buildCues(segments) {
    const list = (segments || [])
      .filter((s) => s && Number.isFinite(s.timeSec) && s.text)
      .slice()
      .sort((a, b) => a.timeSec - b.timeSec);
    const cues = [];
    list.forEach((seg, i) => {
      const chunks = splitCaption(seg.text);
      if (!chunks.length) return;
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const cap = total * 0.9 + 2;
      const next = list[i + 1];
      const gap = next ? next.timeSec - seg.timeSec : cap;
      const span = Math.max(Math.min(gap, cap), total * 0.1);
      let done = 0;
      chunks.forEach((chunk) => {
        const start = seg.timeSec + (span * done) / total;
        done += chunk.length;
        const end = seg.timeSec + (span * done) / total;
        cues.push({ start, end, text: chunk, speaker: seg.speaker || "" });
      });
    });
    return cues;
  }

  function findCue(cues, t) {
    let lo = 0;
    let hi = cues.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (idx < 0) return null;
    return t < cues[idx].end ? cues[idx] : null;
  }

  /* ---------- 浏览器能力 ---------- */

  function fsElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function exitFs() {
    const fn = document.exitFullscreen || document.webkitExitFullscreen;
    return fn ? Promise.resolve(fn.call(document)).catch(() => {}) : Promise.resolve();
  }

  function supportsPip() {
    return Boolean(window.documentPictureInPicture && window.documentPictureInPicture.requestWindow);
  }

  /* ---------- 渲染 ---------- */

  function renderCue(cue) {
    const layer = S.layer;
    layer.textContent = "";
    if (!cue) return;
    const box = document.createElement("div");
    box.className = "vs-cue";
    if (cue.speaker) {
      const speaker = document.createElement("div");
      speaker.className = "vs-speaker";
      speaker.textContent = cue.speaker;
      box.append(speaker);
    }
    const line = document.createElement("div");
    line.className = "vs-text";
    line.textContent = cue.text;
    box.append(line);
    layer.append(box);
  }

  function tick(force) {
    if (!S) return;
    const cue = findCue(S.cues, S.video.currentTime + 0.05);
    if (!force && cue === S.cue) return;
    S.cue = cue;
    renderCue(cue);
  }

  function setBtnIcon(btn, icon) {
    const i = btn.querySelector("i");
    if (i && i.className !== icon) i.className = icon;
  }

  function updateButtons() {
    if (!S) return;
    const { btn } = S;
    btn.cc.setAttribute("aria-pressed", String(S.on));
    btn.cc.title = S.on ? "关闭字幕" : "打开字幕";
    S.layer.classList.toggle("is-off", !S.on);

    btn.size.querySelector(".vs-btn-label").textContent = SIZE_LABELS[S.sizeIdx];
    btn.size.title = `字幕大小：${SIZE_LABELS[S.sizeIdx]}（点击切换）`;
    S.stage.style.setProperty("--vs-scale", String(SIZE_STEPS[S.sizeIdx]));

    btn.auto.setAttribute("aria-pressed", String(S.autoMini));
    btn.auto.title = S.autoMini
      ? "滚动离开时自动小窗：已开启"
      : "滚动离开时自动小窗：已关闭";
    setBtnIcon(btn.auto, S.autoMini ? ICON.autoOn : ICON.auto);

    const miniOn = S.mini !== "off";
    btn.mini.title = miniOn ? "退出页内小窗，回到原位" : "页内小窗";
    setBtnIcon(btn.mini, miniOn ? ICON.miniExit : ICON.mini);

    if (btn.pip) {
      btn.pip.title = S.pip ? "退出系统小窗" : "系统小窗（置顶悬浮，可切到别的窗口继续看）";
      setBtnIcon(btn.pip, S.pip ? ICON.pipExit : ICON.pip);
    }

    const inFs = S.fs || S.pageFs;
    btn.fs.title = inFs ? "退出全屏" : "全屏";
    setBtnIcon(btn.fs, inFs ? ICON.fsExit : ICON.fs);

    syncTrack();
  }

  /** 原生文本轨道只在"浏览器自己接管的全屏"里亮出来，其余时候由 DOM 字幕层负责，免得重复。 */
  function syncTrack() {
    if (!S || !S.track) return;
    const nativeFs = S.nativeFs || S.webkitFs;
    S.track.mode = S.on && nativeFs ? "showing" : "hidden";
  }

  function rebuildTrack() {
    const track = S.track;
    if (!track) return;
    try {
      const old = track.cues ? Array.from(track.cues) : [];
      old.forEach((cue) => track.removeCue(cue));
      if (typeof window.VTTCue === "function") {
        S.cues.forEach((c) => track.addCue(new window.VTTCue(c.start, c.end, c.text)));
      }
    } catch {
      /* 个别浏览器对 hidden 轨道限制多，字幕层照常工作即可 */
    }
  }

  /* ---------- 工具条显隐 ---------- */

  function showUi() {
    if (!S) return;
    S.stage.classList.add("is-ui");
    clearTimeout(S.uiTimer);
    if (!S.video.paused) S.uiTimer = setTimeout(hideUi, UI_IDLE_MS);
  }

  function hideUi() {
    if (!S) return;
    clearTimeout(S.uiTimer);
    S.stage.classList.remove("is-ui");
  }

  /* ---------- 全屏 ---------- */

  function setPageFs(on) {
    if (!S || S.pageFs === on) return;
    S.pageFs = on;
    S.stage.classList.toggle("is-page-fs", on);
    document.body.classList.toggle("vs-lock", on);
    updateButtons();
  }

  async function toggleFullscreen() {
    if (!S || S.pip) return;
    if (S.pageFs) return setPageFs(false);
    if (fsElement() === S.stage) return exitFs();
    const req = S.stage.requestFullscreen || S.stage.webkitRequestFullscreen;
    if (!req) return setPageFs(true);
    try {
      await req.call(S.stage);
    } catch {
      setPageFs(true);
    }
  }

  function onFsChange() {
    if (!S) return;
    const fe = fsElement();
    S.fs = fe === S.stage;
    S.nativeFs = fe === S.video;
    S.stage.classList.toggle("is-fs", S.fs);
    if (S.fs) showUi();
    updateButtons();
  }

  /* ---------- 页内小窗 ---------- */

  function clampMini() {
    if (!S || !S.miniPos) return;
    const rect = S.stage.getBoundingClientRect();
    const left = Math.min(Math.max(0, S.miniPos.left), window.innerWidth - rect.width);
    const top = Math.min(Math.max(0, S.miniPos.top), window.innerHeight - rect.height);
    S.miniPos = { left, top };
    S.stage.style.left = `${left}px`;
    S.stage.style.top = `${top}px`;
    S.stage.style.right = "auto";
    S.stage.style.bottom = "auto";
  }

  function setMini(mode) {
    if (!S || S.pip || S.mini === mode) return;
    if (mode === "off") {
      S.stage.classList.remove("is-mini");
      ["left", "top", "right", "bottom"].forEach((k) => S.stage.style.removeProperty(k));
      S.slot.style.minHeight = "";
    } else {
      if (S.mini === "off") {
        // 先量后改：浮起来之后原位要留出同样高度，页面才不会塌
        S.slot.style.minHeight = `${S.stage.getBoundingClientRect().height}px`;
        S.stage.classList.add("is-mini");
        if (S.miniPos) clampMini();
      }
    }
    S.mini = mode;
    updateButtons();
  }

  function maybeAutoMini() {
    if (!S || S.pip || S.fs || S.pageFs) return;
    if (S.mini !== "off" || S.slotVisible || S.suppressAuto) return;
    if (S.video.paused || !S.autoMini) return;
    setMini("auto");
  }

  function onSlotVisibility(entries) {
    if (!S) return;
    S.slotVisible = entries[entries.length - 1].isIntersecting;
    if (S.slotVisible) {
      S.suppressAuto = false;
      if (S.mini === "auto") setMini("off");
    } else {
      maybeAutoMini();
    }
  }

  function toggleMini() {
    if (!S || S.pip) return;
    if (S.mini !== "off") {
      setMini("off");
      if (!S.slotVisible) {
        S.suppressAuto = true;
        S.slot.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    } else {
      setMini("manual");
    }
  }

  function startDrag(event) {
    if (!S || S.mini === "off" || event.button > 0) return;
    const grip = event.currentTarget;
    const rect = S.stage.getBoundingClientRect();
    const dx = event.clientX - rect.left;
    const dy = event.clientY - rect.top;
    grip.setPointerCapture(event.pointerId);
    const move = (e) => {
      S.miniPos = { left: e.clientX - dx, top: e.clientY - dy };
      clampMini();
    };
    const stop = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", stop);
      grip.removeEventListener("pointercancel", stop);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", stop);
    grip.addEventListener("pointercancel", stop);
    event.preventDefault();
  }

  /* ---------- 系统小窗（Document Picture-in-Picture） ---------- */

  function copyStyles(win) {
    document.querySelectorAll('link[rel="stylesheet"], style').forEach((node) => {
      if (node.tagName === "LINK") {
        const link = win.document.createElement("link");
        link.rel = "stylesheet";
        link.href = node.href; // 小窗文档的 base 不是本页，必须用绝对地址
        win.document.head.append(link);
      } else {
        win.document.head.append(node.cloneNode(true));
      }
    });
  }

  function onPipClosed(win) {
    if (!S || S.pip !== win) return;
    const playing = !S.video.paused;
    S.pip = null;
    S.slot.append(S.stage); // 小窗关掉前把容器接回原位
    S.stage.classList.remove("is-pip");
    S.slot.classList.remove("is-pip-host");
    S.slot.style.minHeight = "";
    if (playing) S.video.play().catch(() => {});
    updateButtons();
  }

  async function togglePip() {
    if (!S) return;
    if (S.pip) {
      S.pip.close();
      return;
    }
    if (!supportsPip()) return;
    if (S.fs) await exitFs();
    setPageFs(false);
    setMini("off");

    const playing = !S.video.paused;
    const hostHeight = S.stage.getBoundingClientRect().height;
    const vw = S.video.videoWidth || 16;
    const vh = S.video.videoHeight || 9;
    const width = 480;
    let win;
    try {
      win = await window.documentPictureInPicture.requestWindow({
        width,
        height: Math.round((width * vh) / vw),
      });
    } catch {
      return; // 用户拒绝或没有手势，保持原状
    }
    if (!S) {
      win.close();
      return;
    }
    copyStyles(win);
    win.document.title = document.title;
    win.document.body.style.cssText =
      "margin:0;padding:0;background:#000;overflow:hidden;display:block;";
    S.pip = win;
    S.slot.style.minHeight = `${hostHeight}px`;
    S.slot.classList.add("is-pip-host");
    S.stage.classList.add("is-pip");
    win.document.body.append(S.stage);
    if (playing) S.video.play().catch(() => {});
    win.addEventListener("pagehide", () => onPipClosed(win), { once: true });
    updateButtons();
  }

  /* ---------- 挂载 / 卸载 ---------- */

  function makeBtn(extraClass, icon, label) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `vs-btn ${extraClass}`;
    const i = document.createElement("i");
    i.className = icon;
    i.setAttribute("aria-hidden", "true");
    btn.append(i);
    if (label !== undefined) {
      const text = document.createElement("span");
      text.className = "vs-btn-label";
      text.textContent = label;
      btn.append(text);
    }
    return btn;
  }

  function attach(video) {
    if (!video || video.tagName !== "VIDEO") return;
    if (S && S.video === video) return;
    detach();

    const slot = document.createElement("div");
    slot.className = "vs-slot";
    const stage = document.createElement("div");
    stage.className = "vs-stage is-paused";
    const layer = document.createElement("div");
    layer.className = "vs-layer";
    layer.setAttribute("aria-live", "off");

    const grip = document.createElement("div");
    grip.className = "vs-grip";
    grip.title = "拖动小窗";
    const gripIcon = document.createElement("i");
    gripIcon.className = ICON.grip;
    gripIcon.setAttribute("aria-hidden", "true");
    grip.append(gripIcon);

    const tools = document.createElement("div");
    tools.className = "vs-tools";
    const btn = {
      cc: makeBtn("vs-cue-only", ICON.cc),
      size: makeBtn("vs-cue-only vs-opt", ICON.size, SIZE_LABELS[1]),
      auto: makeBtn("vs-opt", ICON.auto),
      mini: makeBtn("", ICON.mini),
      pip: supportsPip() ? makeBtn("vs-opt", ICON.pip) : null,
      fs: makeBtn("", ICON.fs),
    };
    btn.cc.dataset.toggle = "1";
    btn.auto.dataset.toggle = "1";
    Object.values(btn).forEach((b) => b && tools.append(b));

    // 原生全屏按钮关掉，换成我们对容器的全屏；也不让浏览器自带的画中画抢戏（它不带字幕层）
    video.setAttribute("controlslist", "nofullscreen noremoteplayback");
    video.setAttribute("playsinline", "");
    video.disablePictureInPicture = true;

    video.replaceWith(slot);
    slot.append(stage);
    stage.append(video, layer, grip, tools);

    let track = null;
    try {
      track = video.addTextTrack("subtitles", "转写字幕", "zh");
      track.mode = "hidden";
    } catch {
      track = null;
    }

    S = {
      video,
      slot,
      stage,
      layer,
      grip,
      btn,
      track,
      cues: [],
      cue: null,
      on: readPref(LS_ON, "1") !== "0",
      sizeIdx: Math.min(
        SIZE_STEPS.length - 1,
        Math.max(0, Number(readPref(LS_SIZE, "1")) || 0)
      ),
      autoMini: readPref(LS_AUTO, "1") !== "0",
      mini: "off",
      miniPos: null,
      pip: null,
      fs: false,
      pageFs: false,
      nativeFs: false,
      webkitFs: false,
      slotVisible: true,
      suppressAuto: false,
      uiTimer: 0,
      timer: 0,
      io: null,
      cleanups: [],
    };

    const on = (target, type, fn, opts) => {
      target.addEventListener(type, fn, opts);
      S.cleanups.push(() => target.removeEventListener(type, fn, opts));
    };

    on(btn.cc, "click", () => {
      S.on = !S.on;
      writePref(LS_ON, S.on ? "1" : "0");
      updateButtons();
    });
    on(btn.size, "click", () => {
      S.sizeIdx = (S.sizeIdx + 1) % SIZE_STEPS.length;
      writePref(LS_SIZE, String(S.sizeIdx));
      updateButtons();
    });
    on(btn.auto, "click", () => {
      S.autoMini = !S.autoMini;
      writePref(LS_AUTO, S.autoMini ? "1" : "0");
      if (!S.autoMini && S.mini === "auto") setMini("off");
      updateButtons();
    });
    on(btn.mini, "click", toggleMini);
    if (btn.pip) on(btn.pip, "click", togglePip);
    on(btn.fs, "click", toggleFullscreen);
    on(grip, "pointerdown", startDrag);

    // 工具条跟着鼠标/触摸出现，播放中几秒不动就收起，和原生控制条的节奏一致
    on(stage, "pointermove", showUi);
    on(stage, "pointerdown", showUi);
    on(stage, "pointerleave", () => {
      if (!S.video.paused) S.uiTimer = setTimeout(hideUi, 800);
    });
    on(stage, "focusin", showUi);
    on(video, "dblclick", (e) => {
      const rect = video.getBoundingClientRect();
      if (e.clientY > rect.bottom - 64) return; // 双击在原生控制条上不算
      toggleFullscreen();
    });

    const startTimer = () => {
      stopTimer();
      S.timer = setInterval(() => tick(false), TICK_MS);
    };
    const stopTimer = () => {
      clearInterval(S.timer);
      S.timer = 0;
    };
    const syncPlayState = () => {
      stage.classList.toggle("is-paused", video.paused);
      if (video.paused) {
        stopTimer();
        showUi();
        clearTimeout(S.uiTimer);
      } else {
        startTimer();
        showUi();
      }
    };
    on(video, "play", () => {
      syncPlayState();
      maybeAutoMini();
    });
    on(video, "playing", syncPlayState);
    on(video, "pause", syncPlayState);
    on(video, "ended", syncPlayState);
    ["timeupdate", "seeking", "seeked", "loadedmetadata"].forEach((type) =>
      on(video, type, () => tick(false))
    );

    on(document, "fullscreenchange", onFsChange);
    on(document, "webkitfullscreenchange", onFsChange);
    on(video, "webkitbeginfullscreen", () => {
      S.webkitFs = true;
      syncTrack();
    });
    on(video, "webkitendfullscreen", () => {
      S.webkitFs = false;
      syncTrack();
    });
    on(document, "keydown", (e) => {
      if (e.key === "Escape" && S.pageFs) setPageFs(false);
    });
    on(window, "resize", clampMini);
    on(window, "pagehide", () => S && S.pip && S.pip.close());

    if (typeof IntersectionObserver === "function") {
      S.io = new IntersectionObserver(onSlotVisibility, { threshold: 0 });
      S.io.observe(slot);
    }

    setSegments(storedSegments);
    syncPlayState();
    updateButtons();
  }

  function detach() {
    if (!S) return;
    const state = S;
    S = null;
    clearInterval(state.timer);
    clearTimeout(state.uiTimer);
    state.cleanups.forEach((fn) => fn());
    if (state.io) state.io.disconnect();
    try {
      state.video.pause();
    } catch {
      /* 元素已被移走时 pause 可能抛，无关紧要 */
    }
    if (state.pip) state.pip.close();
    if (fsElement() === state.stage) exitFs();
    document.body.classList.remove("vs-lock");
  }

  function setSegments(segments) {
    storedSegments = Array.isArray(segments) ? segments : [];
    if (!S) return;
    S.cues = buildCues(storedSegments);
    S.cue = null;
    S.stage.classList.toggle("has-cues", S.cues.length > 0);
    rebuildTrack();
    tick(true);
  }

  window.VideoSubtitles = {
    attach,
    detach,
    setSegments,
    // 暴露给调试和单测
    _splitCaption: splitCaption,
    _buildCues: buildCues,
    _findCue: findCue,
  };
})();
