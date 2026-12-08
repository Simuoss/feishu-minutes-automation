/* 详情页：转写、媒体同步、转写来源、说话人。 */

function parseTranscript(text) {
  const lines = text.split(/\r?\n/);
  const headerLines = [];
  let index = 0;

  while (index < lines.length) {
    if (SPEAKER_LINE_RE.test(lines[index])) break;
    headerLines.push(lines[index]);
    index += 1;
  }

  const segments = [];
  while (index < lines.length) {
    const match = lines[index].match(SPEAKER_LINE_RE);
    if (!match) {
      index += 1;
      continue;
    }
    const speaker = match[1].trim();
    const timeSec = parseTimestamp(match[2]);
    index += 1;
    const contentLines = [];
    while (index < lines.length && !SPEAKER_LINE_RE.test(lines[index])) {
      contentLines.push(lines[index]);
      index += 1;
    }
    segments.push({
      speaker,
      timeSec,
      text: contentLines.join("\n").trim(),
    });
  }

  return {
    header: headerLines.join("\n").trim(),
    segments,
  };
}

function renderTranscript(parsed) {
  const container = $("#transcript-scroll");
  container.innerHTML = "";

  if (parsed.header) {
    container.insertAdjacentHTML(
      "beforeend",
      `<div class="transcript-preamble">${escapeHtml(parsed.header)}</div>`
    );
  }

  parsed.segments.forEach((segment, idx) => {
    container.insertAdjacentHTML(
      "beforeend",
      `
      <article class="transcript-segment" data-index="${idx}" data-time="${segment.timeSec}">
        <header class="segment-meta">${escapeHtml(segment.speaker)} · ${formatTimestamp(segment.timeSec)}</header>
        <p class="segment-text">${escapeHtml(segment.text)}</p>
      </article>
    `
    );
  });

  container.querySelectorAll(".transcript-segment").forEach((el) => {
    el.addEventListener("click", () => {
      const time = Number(el.dataset.time);
      if (!detailState.mediaElement || !Number.isFinite(time)) return;
      detailState.mediaElement.currentTime = time;
      if (detailState.scrollMode === "follow") {
        syncTranscriptToMedia({ force: true });
      }
    });
  });
}

function findSegmentIndex(currentTime) {
  const segments = detailState.segments;
  if (!segments.length) return -1;
  let active = 0;
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i].timeSec <= currentTime + 0.05) active = i;
    else break;
  }
  return active;
}

function syncTranscriptToMedia({ force = false } = {}) {
  if (detailState.scrollMode !== "follow" && !force) return;
  const media = detailState.mediaElement;
  const container = $("#transcript-scroll");
  if (!media || !container || !detailState.segments.length) return;

  const index = findSegmentIndex(media.currentTime);
  if (index < 0) return;

  const segments = container.querySelectorAll(".transcript-segment");
  segments.forEach((el, i) => {
    el.classList.toggle("is-active", i === index);
  });

  if (index !== detailState.activeSegmentIndex || force) {
    detailState.activeSegmentIndex = index;
    const activeEl = segments[index];
    if (activeEl) {
      activeEl.scrollIntoView({ block: "center", behavior: force ? "auto" : "smooth" });
    }
  }
}

function updateScrollModeButton() {
  const btn = $("#scroll-mode-btn");
  const hint = $("#sync-hint");
  if (!btn) return;
  if (detailState.scrollMode === "follow") {
    setBtnContent(btn, "focus-3-line", "跟随模式");
    btn.classList.add("is-follow");
    if (hint) hint.textContent = "播放或拖动进度条时，转写自动滚动到对应位置";
  } else {
    setBtnContent(btn, "cursor-line", "自由模式");
    btn.classList.remove("is-follow");
    if (hint) hint.textContent = "转写可独立滚动；点击段落可跳转播放位置";
  }
}

function toggleScrollMode() {
  detailState.scrollMode = detailState.scrollMode === "follow" ? "free" : "follow";
  localStorage.setItem("minutes_scroll_mode", detailState.scrollMode);
  updateScrollModeButton();
  if (detailState.scrollMode === "follow") {
    syncTranscriptToMedia({ force: true });
  } else {
    $("#transcript-scroll")
      .querySelectorAll(".transcript-segment.is-active")
      .forEach((el) => el.classList.remove("is-active"));
    detailState.activeSegmentIndex = -1;
  }
}

function setupDetailSync(mediaElement, transcriptText) {
  teardownDetailSync();
  if (!mediaElement || !transcriptText) return;

  const parsed = parseTranscript(transcriptText);
  detailState.fullTranscriptText = transcriptText;
  detailState.segments = parsed.segments;
  detailState.mediaElement = mediaElement;
  // 视频上的字幕和下面滚动的转写吃同一份分段
  window.VideoSubtitles?.setSegments(parsed.segments);

  renderTranscript(parsed);
  updateScrollModeButton();
  $("#sync-toolbar").classList.remove("hidden");

  const onTimeUpdate = () => syncTranscriptToMedia();
  const onSeeked = () => syncTranscriptToMedia({ force: true });
  const onSeeking = () => syncTranscriptToMedia({ force: true });
  const onPlay = () => syncTranscriptToMedia({ force: true });

  mediaElement.addEventListener("timeupdate", onTimeUpdate);
  mediaElement.addEventListener("seeked", onSeeked);
  mediaElement.addEventListener("seeking", onSeeking);
  mediaElement.addEventListener("play", onPlay);

  detailState.mediaHandlers = { onTimeUpdate, onSeeked, onSeeking, onPlay };
  syncTranscriptToMedia({ force: true });
}

function teardownDetailSync() {
  const media = detailState.mediaElement;
  const handlers = detailState.mediaHandlers;
  if (media && handlers) {
    media.removeEventListener("timeupdate", handlers.onTimeUpdate);
    media.removeEventListener("seeked", handlers.onSeeked);
    media.removeEventListener("seeking", handlers.onSeeking);
    media.removeEventListener("play", handlers.onPlay);
  }
  detailState.fullTranscriptText = "";
  detailState.segments = [];
  window.VideoSubtitles?.setSegments([]);
  detailState.mediaElement = null;
  detailState.mediaHandlers = null;
  detailState.activeSegmentIndex = -1;
  $("#sync-toolbar")?.classList.add("hidden");
  const scroll = $("#transcript-scroll");
  if (scroll) scroll.innerHTML = "";
}

async function fetchTranscriptText(minuteToken) {
  const path = withOwnerQuery(`/meetings/local/${minuteToken}/transcript`);
  const res = await apiFetch(path);
  if (!res.ok) throw new Error("转写加载失败");
  const data = await res.json();
  return data.transcript || "";
}

function applyTranscript(text, mediaElement) {
  detailState.fullTranscriptText = text || "";
  if (!text) {
    $("#transcript-scroll").innerHTML = `<p class="muted">暂无转写</p>`;
    return;
  }
  if (mediaElement) setupDetailSync(mediaElement, text);
  else renderTranscript(parseTranscript(text));
}

async function loadTranscript(minuteToken, mediaElement) {
  try {
    const text = await fetchTranscriptText(minuteToken);
    applyTranscript(text, mediaElement);
  } catch (e) {
    $("#transcript-scroll").innerHTML =
      `<p class="muted">转写加载失败：${escapeHtml(e.message || "")}</p>`;
  }
}

/** 访问票就绪后挂载媒体播放器；R2 绝对 URL 不拼 ticket。 */
function mountDetailMedia(data) {
  let mediaElement = null;
  let hasMedia = false;
  const mediaEl = $("#media-players");
  window.VideoSubtitles?.detach();
  mediaEl.innerHTML = "";
  (data.media_files || []).forEach((mf) => {
    hasMedia = true;
    const label = escapeHtml(mf.name);
    let mediaUrl = mf.url || "";
    if (/^https?:\/\//i.test(mediaUrl)) {
      try {
        const target = new URL(mediaUrl);
        const apiHost = new URL(API).host;
        if (target.host === apiHost) {
          mediaUrl = withAccessTicketQuery(withOwnerQuery(mediaUrl));
        }
      } catch {
        /* keep as-is */
      }
    } else {
      mediaUrl = withAccessTicketQuery(
        withOwnerQuery(
          mediaUrl ||
            `${API}/meetings/local/${detailState.token}/media/${encodeURIComponent(mf.name)}`
        )
      );
    }
    if (mf.kind === "video") {
      mediaEl.insertAdjacentHTML(
        "beforeend",
        `<div class="media-card"><p class="media-name">${label}</p><video controls preload="metadata" src="${mediaUrl}"></video></div>`
      );
      if (!mediaElement) mediaElement = mediaEl.querySelector("video");
    } else if (mf.kind === "audio") {
      mediaEl.insertAdjacentHTML(
        "beforeend",
        `<div class="media-card"><p class="media-name">${label}</p><audio controls preload="metadata" src="${mediaUrl}"></audio></div>`
      );
      if (!mediaElement) mediaElement = mediaEl.querySelector("audio");
    } else {
      mediaEl.insertAdjacentHTML(
        "beforeend",
        `<div class="media-card"><p class="media-name">${label}</p><a class="btn btn-sm" href="${mediaUrl}" target="_blank" rel="noopener">${btnContent("download-2-line", "下载文件")}</a></div>`
      );
    }
  });
  if (hasMedia) $("#media-section").classList.remove("hidden");
  // 只给和转写同步的那个主视频挂字幕；音频没有画面可叠
  if (mediaElement && mediaElement.tagName === "VIDEO") {
    window.VideoSubtitles?.attach(mediaElement);
  }
  return mediaElement;
}

function stopTranscribePolling() {
  if (detailState.transcribeTimer) {
    clearInterval(detailState.transcribeTimer);
    detailState.transcribeTimer = null;
  }
}

/**
 * 自建转写阶段没有 SSE 通道（那条通道只服务纪要），所以轮询进度接口；
 * 一旦转写作业结束、进度换成纪要，就切回 SSE。
 */
function followTranscribeProgress(token) {
  stopTranscribePolling();
  detailState.transcribeTimer = setInterval(async () => {
    if (detailState.token !== token) {
      stopTranscribePolling();
      return;
    }
    try {
      const res = await apiFetch(
        withOwnerQuery(`/meetings/${token}/summary/progress`)
      );
      if (!res.ok) return;
      const data = await res.json();
      if (data.job_type === "TRANSCRIBE" && data.status !== "FAILED") {
        applySummaryStatus(data);
        return;
      }
      stopTranscribePolling();
      applySummaryStatus(data);
      if (data.status === "QUEUED" || data.status === "GENERATING") {
        openSummaryStream(token);
      } else if (data.status === "FAILED") {
        showSummaryProgress(true, {
          label: `${data.stage || "失败"}：${data.error_message || "未知原因"}`,
          statusHint: data,
        });
      }
    } catch {
      /* 轮询失败等下一拍 */
    }
  }, 2000);
}

async function maybeFollowSummaryStream(token) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const prog = await apiFetch(
        withOwnerQuery(`/meetings/${token}/summary/progress`)
      );
      if (prog.status === 404) {
        if (attempt < 5) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          continue;
        }
        return;
      }
      if (!prog.ok) return;
      const data = await prog.json();
      applySummaryStatus(data);
      if (data.job_type === "TRANSCRIBE") {
        if (data.status === "QUEUED" || data.status === "GENERATING") {
          followTranscribeProgress(token);
        }
        return;
      }
      if (data.status === "QUEUED" || data.status === "GENERATING") {
        openSummaryStream(token);
      }
      return;
    } catch {
      if (attempt >= 5) return;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

const TRANSCRIPT_SOURCE_TEXT = {
  feishu: "飞书自带转写",
  asr: "自建转写",
  import: "导入的文本",
};

/** 转写来源条：显示现在读的是哪份，并给出可切换的方向。 */
async function loadTranscriptSource(minuteToken) {
  const bar = $("#transcript-source-bar");
  if (!bar) return;
  bar.classList.add("hidden");
  try {
    const res = await apiFetch(
      withOwnerQuery(`/meetings/${minuteToken}/transcript/source`)
    );
    if (!res.ok) return;
    renderTranscriptSource(await res.json());
  } catch {
    /* 来源条是附加信息，失败不影响看转写 */
  }
}

function renderTranscriptSource(data) {
  const bar = $("#transcript-source-bar");
  if (!bar || !data) return;
  detailState.transcriptSource = data.source;
  $("#transcript-source-name").textContent =
    TRANSCRIPT_SOURCE_TEXT[data.source] || data.source;

  const hint = $("#transcript-source-hint");
  if (data.source === "feishu" && typeof data.coverage === "number") {
    hint.textContent = `覆盖录音 ${Math.round(data.coverage * 100)}%`;
  } else if (data.source === "import") {
    hint.textContent = "随文件一起导入，没有对应音频";
  } else {
    hint.textContent = "";
  }

  $("#switch-to-asr-btn").classList.toggle("hidden", !data.can_switch_to_asr);
  $("#switch-to-feishu-btn").classList.toggle(
    "hidden",
    !data.can_switch_to_feishu
  );
  bar.classList.remove("hidden");
}

const SWITCH_CONFIRM = {
  asr:
    "改用自建转写会重新识别整段录音，并在完成后重新生成纪要。" +
    "识别按量计费，长课可能要跑很久。确定继续？",
  feishu:
    "改回飞书自带转写会删掉自建那份转写，并重新生成纪要。" +
    "这场会议的说话人声纹映射也会一起清掉。确定继续？",
};

async function switchTranscriptSource(source) {
  const token = detailState.token;
  if (!token || !window.confirm(SWITCH_CONFIRM[source])) return;
  const buttons = [$("#switch-to-asr-btn"), $("#switch-to-feishu-btn")];
  buttons.forEach((btn) => btn && (btn.disabled = true));
  const hint = $("#transcript-source-hint");
  hint.textContent = "正在提交…";
  try {
    const res = await apiFetch(
      withOwnerQuery(`/meetings/${token}/transcript/source`),
      { method: "POST", body: JSON.stringify({ source }) }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        typeof data.detail === "string" ? data.detail : res.statusText
      );
    }
    renderTranscriptSource(data);
    hint.textContent = data.message || "已提交";
    if (source === "asr") followTranscribeProgress(token);
    else openSummaryStream(token);
  } catch (e) {
    hint.textContent = `切换失败：${e.message || e}`;
  } finally {
    buttons.forEach((btn) => btn && (btn.disabled = false));
  }
}

/**
 * 说话人命名面板：只对超管出现。
 * 人物库是全站共享的，普通管理员只看得到已命名的结果。
 */
async function loadMeetingSpeakers(minuteToken) {
  const panel = $("#speaker-panel");
  const list = $("#speaker-panel-list");
  if (!panel || !list) return;
  panel.classList.add("hidden");
  if (!isSuperAdminView() || !getSuperJwt()) return;
  try {
    const res = await apiFetch(
      withOwnerQuery(`/admin/voiceprints/meeting/${minuteToken}`)
    );
    if (!res.ok) return;
    const data = await res.json();
    const items = (data.items || []).filter((item) => item.voiceprint_id);
    if (!items.length) return;
    list.innerHTML = items
      .map((item) => {
        const minutes = Math.round((item.talk_ms || 0) / 60000);
        const talk = minutes >= 1 ? `${minutes} 分钟` : "不足 1 分钟";
        return `<div class="speaker-row" data-voiceprint-id="${item.voiceprint_id}">
          <span class="speaker-label">${escapeHtml(item.local_label)}</span>
          <span class="speaker-talk">${escapeHtml(talk)}</span>
          <input type="text" class="speaker-name-input" maxlength="64"
            placeholder="未命名" value="${escapeHtml(item.display_name || "")}" />
          <button type="button" class="btn btn-sm" data-save-speaker>保存</button>
        </div>`;
      })
      .join("");
    $("#speaker-panel-status").textContent = "";
    panel.classList.remove("hidden");
  } catch {
    /* 命名面板是附加能力，失败不影响看转写 */
  }
}

async function saveSpeakerName(row) {
  const status = $("#speaker-panel-status");
  const id = row.dataset.voiceprintId;
  const name = row.querySelector(".speaker-name-input")?.value || "";
  if (!id) return;
  try {
    const res = await apiFetch(`/admin/voiceprints/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ display_name: name }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(typeof err.detail === "string" ? err.detail : res.statusText);
    }
    status.textContent = "已保存，正在刷新转写…";
    await loadTranscript(detailState.token, detailState.mediaElement);
    await loadMeetingSpeakers(detailState.token);
    status.textContent = "已保存";
  } catch (e) {
    status.textContent = `保存失败：${e.message || e}`;
  }
}
