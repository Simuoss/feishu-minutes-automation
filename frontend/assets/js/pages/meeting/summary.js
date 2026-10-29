/* 详情页：纪要渲染、进度条、SSE 与生成。 */

function anchorSeconds(text) {
  if (!TIME_ANCHOR_RE.test(text)) return null;
  return parseTimestamp(text);
}

// 纪要图片只认相对 assets/fig-*，拒绝外链（防 XSS / 钓鱼）
function resolveAssetUrl(path) {
  const raw = String(path || "").trim();
  if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("//")) {
    return null;
  }
  const name = raw.replace(/^\.?\/*/, "").replace(/^assets\//, "");
  if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) {
    return null;
  }
  if (!/^fig-[\w.-]+\.(jpe?g|png|webp|gif)$/i.test(name)) {
    return null;
  }
  if (!detailState.token) return null;
  return withAccessTicketQuery(
    withOwnerQuery(
      `${API}/meetings/${detailState.token}/summary/assets/${encodeURIComponent(name)}`
    )
  );
}

function renderMarkdown(markdown) {
  return renderSafeMarkdown(markdown, {
    resolveAssetUrl,
    isTimeAnchor: (code) => TIME_ANCHOR_RE.test(code),
    timeAnchorSeconds: anchorSeconds,
  });
}

function bindTimeAnchors() {
  $("#summary-content")
    .querySelectorAll(".time-anchor")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const seconds = Number(btn.dataset.sec);
        const media = detailState.mediaElement;
        if (!media || !Number.isFinite(seconds)) return;
        media.currentTime = seconds;
        media.play?.().catch(() => {});
        media.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
    });
}

function switchDetailTab(tab) {
  detailState.activeTab = tab;
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.tab === tab);
  });
  $("#summary-pane").classList.toggle("hidden", tab !== "summary");
  $("#transcript-pane").classList.toggle("hidden", tab !== "transcript");
}

const SCENE_LABELS = {
  LECTURE: "讲课纪要",
  MEETING: "会议纪要",
  INTERVIEW: "面试记录",
};

function summaryMetaText(meta) {
  if (!meta) return "";
  const parts = [];
  if (meta.scene) parts.push(SCENE_LABELS[meta.scene] || meta.scene);
  if (meta.generated_at) parts.push(`生成于 ${formatTime(meta.generated_at)}`);
  if (meta.summary_chars) parts.push(`${meta.summary_chars} 字`);
  if (meta.anchor_total) {
    const aligned = meta.anchor_aligned ? `，校正 ${meta.anchor_aligned} 个` : "";
    parts.push(`${meta.anchor_total} 个时间锚点${aligned}`);
  }
  if (meta.figure_used) {
    const dropped = (meta.figure_planned || 0) - meta.figure_used;
    parts.push(`配图 ${meta.figure_used} 张${dropped > 0 ? `，弃用 ${dropped} 张` : ""}`);
  }
  if (meta.figure_redacted || meta.figure_abandoned) {
    parts.push(
      `脱敏 打码 ${meta.figure_redacted || 0} / 放弃 ${meta.figure_abandoned || 0}`
    );
  }
  if (meta.model) parts.push(meta.model);
  if (meta.elapsed_seconds) parts.push(`耗时 ${Math.round(meta.elapsed_seconds)}s`);
  if (meta.truncated) parts.push("⚠️ 输出被截断，结尾可能不完整");
  return parts.join(" · ");
}

const STAGE_DEFS = {
  queue: {
    id: "queue",
    title: "排队等待",
    desc: "任务已入队：可能在等同账号上一场纪要、模型槽位或分享片压缩",
  },
  transcribe: {
    id: "transcribe",
    title: "自建转写",
    desc: "把音视频送给识别服务，补全飞书没转完的部分，或给导入的媒体做全文识别",
  },
  parse: {
    id: "parse",
    title: "解析转写",
    desc: "整理发言段落，为成文与锚点做准备",
  },
  scene: {
    id: "scene",
    title: "判定场景",
    desc: "看开头与发言分布，判断这场是讲课、会议还是面试",
  },
  figures: {
    id: "figures",
    title: "准备配图",
    desc: "抽帧判断共享屏幕，规划并筛选截图",
  },
  redact: {
    id: "redact",
    title: "敏感脱敏",
    desc: "扫描敏感信息、打码并复核",
  },
  write: {
    id: "write",
    title: "模型成文",
    desc: "读图与转写，按知识结构写纪要正文",
  },
  finalize: {
    id: "finalize",
    title: "收尾落盘",
    desc: "校正时间锚点、清理配图并写入本地",
  },
  share: {
    id: "share",
    title: "压缩分享片",
    desc: "把原片压成可分享的小视频，和成文可以同时进行",
  },
};

const DEFAULT_STAGE_IDS = [
  "queue",
  "parse",
  "scene",
  "figures",
  "redact",
  "write",
  "finalize",
];

function stagesForProgress(data) {
  const profile = data && data.progress_profile;
  if (!profile) {
    return DEFAULT_STAGE_IDS.map((id) => STAGE_DEFS[id]);
  }
  const ids = ["queue"];
  if (profile.has_transcribe) ids.push("transcribe");
  ids.push("parse", "scene");
  if (profile.has_figures) ids.push("figures", "redact");
  ids.push("write", "finalize");
  if (profile.has_share) ids.push("share");
  return ids.map((id) => {
    const stage = STAGE_DEFS[id];
    if (id !== "transcribe") return stage;
    if (profile.id === "import_audio" || profile.id === "import_video") {
      return {
        ...stage,
        desc: "导入的媒体没有飞书转写，正在做全文识别",
      };
    }
    return {
      ...stage,
      desc: "飞书只转了前几分钟，正在用自建识别补全后半段",
    };
  });
}

function resolveSummaryStageId(data, stages) {
  if (!data) return "queue";
  const ids = new Set((stages || []).map((item) => item.id));
  const hasFigures = ids.has("figures");
  const hasTranscribe = ids.has("transcribe");
  if (data.status === "FAILED") return ids.has("finalize") ? "finalize" : "write";
  if (data.status === "QUEUED" || data.status === "PENDING") return "queue";
  const stage = String(data.stage || "");
  const percent = Number(data.percent) || 0;
  if (data.job_type === "TRANSCRIBE" || /自建转写/.test(stage)) {
    return hasTranscribe ? "transcribe" : "parse";
  }
  if (/压缩分享/.test(stage)) return ids.has("share") ? "share" : "queue";
  if (/排队|槽位|同账号/.test(stage)) return "queue";
  if (/无画面|跳过配图|直接成文/.test(stage)) return "write";
  if (/解析转写/.test(stage) || (percent > 0 && percent < 6)) return "parse";
  if (/场景|讲课还是会议/.test(stage)) return "scene";
  if (hasFigures) {
    if (/敏感|打码|脱敏|扫描 .* 张截图/.test(stage) || (percent >= 32 && percent < 40)) {
      return "redact";
    }
    if (
      /探测视频|抽帧|共享屏幕|规划截图|筛选|挑出|看抽帧|抽取画面样本/.test(stage) ||
      (percent >= 6 && percent < 32)
    ) {
      return "figures";
    }
  }
  if (
    /模型|读 .* 张截图|生成中|重试/.test(stage) ||
    (percent >= 40 && percent < 90) ||
    detailState.streamBuffer.length > 0
  ) {
    return "write";
  }
  if (/校正|清理|写入|落盘|同步/.test(stage) || percent >= 90) return "finalize";
  if (percent <= 0) return "queue";
  if (percent < 8) return "parse";
  if (hasFigures && percent < 32) return "figures";
  if (hasFigures && percent < 40) return "redact";
  if (!hasFigures && percent < 40) return "scene";
  if (percent < 90) return "write";
  return "finalize";
}

function renderSummaryStages(data) {
  const root = $("#summary-stage-steps");
  const modeEl = $("#summary-stage-mode");
  if (!root) return;
  const stages = stagesForProgress(data);
  const activeId = resolveSummaryStageId(data, stages);
  const activeIndex = stages.findIndex((item) => item.id === activeId);
  const failed = data?.status === "FAILED";
  const modeLabel = data?.progress_profile?.label || "";
  if (modeEl) {
    modeEl.textContent = modeLabel ? `进度模式：${modeLabel}` : "";
    modeEl.classList.toggle("hidden", !modeLabel);
  }
  root.style.gridTemplateColumns = `repeat(${stages.length}, minmax(0, 1fr))`;

  root.innerHTML = stages.map((stage, index) => {
    let stateClass = "is-pending";
    if (failed && index === activeIndex) stateClass = "is-failed";
    else if (index < activeIndex) stateClass = "is-done";
    else if (index === activeIndex) stateClass = "is-active";
    return `
      <li class="summary-stage ${stateClass}" data-stage="${stage.id}">
        <span class="summary-stage-index">阶段 ${index + 1}/${stages.length}</span>
        <span class="summary-stage-title">${escapeHtml(stage.title)}</span>
        <span class="summary-stage-desc">${escapeHtml(stage.desc)}</span>
      </li>`;
  }).join("");
}

function showSummaryProgress(visible, { label = "", statusHint = null } = {}) {
  const root = $("#summary-progress");
  const labelEl = $("#summary-progress-label");
  if (!root) return;
  root.classList.toggle("hidden", !visible);
  if (visible) {
    renderSummaryStages(detailState.lastStatus || statusHint || { status: "QUEUED", percent: 0, stage: "排队中" });
  }
  if (labelEl) labelEl.textContent = label;
}

function renderMetrics(metrics) {
  const root = $("#summary-metrics");
  const empty = $("#sidebar-metrics-empty");
  if (!root) return;
  if (!metrics || !metrics.has_summary) {
    root.classList.add("hidden");
    root.innerHTML = "";
    if (empty) empty.classList.remove("hidden");
    return;
  }
  const tokens =
    metrics.total_tokens != null
      ? `${metrics.total_tokens} tok（入 ${metrics.input_tokens || 0} / 出 ${metrics.output_tokens || 0}）`
      : "—";
  const funnel = [
    metrics.figure_planned != null ? `备选 ${metrics.figure_planned}` : null,
    metrics.figure_for_writing != null ? `成文 ${metrics.figure_for_writing}` : null,
    metrics.figure_used != null ? `采用 ${metrics.figure_used}` : null,
  ]
    .filter(Boolean)
    .join(" → ");
  const redact = [
    metrics.figure_scanned != null ? `扫描 ${metrics.figure_scanned}` : null,
    metrics.figure_sensitive != null ? `敏感 ${metrics.figure_sensitive}` : null,
    metrics.figure_redacted != null ? `打码 ${metrics.figure_redacted}` : null,
    metrics.figure_abandoned != null ? `放弃 ${metrics.figure_abandoned}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  root.innerHTML = `
    <div class="metrics-grid metrics-grid-sidebar">
      <div><span class="metrics-label">场景</span><span>${escapeHtml(SCENE_LABELS[metrics.scene] || metrics.scene || "—")}</span></div>
      <div><span class="metrics-label">Token</span><span>${escapeHtml(tokens)}</span></div>
      <div><span class="metrics-label">耗时</span><span>${metrics.elapsed_seconds != null ? `${Math.round(metrics.elapsed_seconds)}s` : "—"}</span></div>
      <div><span class="metrics-label">锚点</span><span>${metrics.anchor_total || 0}（校正 ${metrics.anchor_aligned || 0}，可疑 ${metrics.anchor_suspicious_count || 0}）</span></div>
      <div><span class="metrics-label">配图漏斗</span><span>${escapeHtml(funnel || "—")}</span></div>
      <div><span class="metrics-label">脱敏</span><span>${escapeHtml(redact || "—")}</span></div>
      <div><span class="metrics-label">截断</span><span>${metrics.truncated ? "是" : "否"}</span></div>
    </div>`;
  root.classList.remove("hidden");
  if (empty) empty.classList.add("hidden");
}

async function loadMetrics(token) {
  try {
    const res = await apiFetch(withOwnerQuery(`/meetings/${token}/summary/metrics`));
    if (!res.ok) {
      renderMetrics(null);
      return;
    }
    renderMetrics(await res.json());
  } catch {
    renderMetrics(null);
  }
}

function redactionWhyText(fig) {
  const labels = (fig.regions || [])
    .map((r) => (r.label || "").trim())
    .filter(Boolean);
  const unique = [...new Set(labels)];
  if (unique.length) return `涉敏原因：${unique.join("、")}`;
  const attemptReason =
    fig.attempts && fig.attempts.length
      ? fig.attempts[fig.attempts.length - 1].reason
      : "";
  if (fig.abandon_reason) return `涉敏说明：${fig.abandon_reason}`;
  if (attemptReason) return `涉敏说明：${attemptReason}`;
  return "涉敏原因：系统检出敏感信息";
}

function renderRedactionPanel(audit) {
  const panel = $("#redaction-panel");
  const list = $("#redaction-list");
  const summary = $("#redaction-summary");
  const empty = $("#sidebar-redaction-empty");
  if (!panel || !list || !summary) return;
  if (!audit || !(audit.figures || []).length) {
    panel.classList.add("hidden");
    list.innerHTML = "";
    if (empty) empty.classList.remove("hidden");
    return;
  }
  if (empty) empty.classList.add("hidden");
  summary.textContent = `扫描 ${audit.scanned} · 敏感 ${audit.sensitive} · 已打码 ${audit.redacted} · 放弃 ${audit.abandoned}`;
  const interesting = (audit.figures || []).filter(
    (f) => f.sensitive || f.status === "ABANDONED" || f.status === "MANUAL_APPROVED"
  );
  if (!interesting.length) {
    list.innerHTML = `<p class="redaction-empty">本场未检出敏感配图。</p>`;
    panel.classList.remove("hidden");
    return;
  }
  list.innerHTML = interesting
    .map((fig) => {
      const token = detailState.token;
      const status = String(fig.status || "").toUpperCase();
      const canShow =
        Boolean(fig.asset_url) &&
        (status === "REDACTED" || status === "MANUAL_APPROVED");
      let imgSrc = "";
      if (canShow) {
        const raw = String(fig.asset_url);
        if (/^https?:\/\//i.test(raw)) imgSrc = raw;
        else if (raw.startsWith("/api/")) imgSrc = `${location.origin}${raw}`;
        else {
          imgSrc = withOwnerQuery(
            `${API}/meetings/${token}/summary/assets/${encodeURIComponent(fig.figure_id)}.jpg`
          );
        }
        imgSrc = withAccessTicketQuery(imgSrc);
      }
      const effect =
        status === "ABANDONED"
          ? "脱敏效果：已放弃该图（未进入纪要）"
          : status === "REDACTED" || status === "MANUAL_APPROVED"
            ? "脱敏效果：敏感区域已马赛克处理"
            : `状态：${status}`;
      return `
      <article class="redaction-card" data-figure-id="${escapeHtml(fig.figure_id)}">
        <header>
          <strong>${escapeHtml(fig.figure_id)}</strong>
          <span class="redaction-status status-${escapeHtml(status.toLowerCase())}">${escapeHtml(status)}</span>
        </header>
        <p class="redaction-reason">${escapeHtml(redactionWhyText(fig))}</p>
        <p class="redaction-effect">${escapeHtml(effect)}</p>
        <div class="redaction-images">
          ${
            imgSrc
              ? `<figure><img src="${imgSrc}" alt="脱敏后配图" loading="lazy" /><figcaption>脱敏后</figcaption></figure>`
              : `<p class="redaction-empty">无可展示的打码图</p>`
          }
        </div>
      </article>`;
    })
    .join("");
  panel.classList.remove("hidden");
}

async function loadRedactionAudit(token) {
  try {
    const res = await apiFetch(withOwnerQuery(`/meetings/${token}/redaction/audit`));
    if (!res.ok) {
      renderRedactionPanel(null);
      return;
    }
    renderRedactionPanel(await res.json());
  } catch {
    renderRedactionPanel(null);
  }
}

function renderSummary(markdown, meta, { loadSide = true } = {}) {
  const hasBody = Boolean(markdown);
  detailState.summaryMarkdown = markdown || "";
  const content = $("#summary-content");
  if (!content) return;

  content.innerHTML = hasBody ? renderMarkdown(markdown) : "";
  $("#summary-empty").classList.toggle("hidden", hasBody);
  $("#copy-summary-btn").classList.toggle("hidden", !hasBody);
  $("#summary-meta").textContent = hasBody ? summaryMetaText(meta) : "";
  setBtnContent(
    $("#generate-summary-btn"),
    hasBody ? "refresh-line" : "magic-line",
    hasBody ? "重新生成" : "生成纪要"
  );
  if (hasBody) bindTimeAnchors();
  // 首屏由 openDetail 并行拉侧栏；生成完成 / 手动刷新仍走这里
  if (loadSide && detailState.token) {
    loadMetrics(detailState.token);
    loadRedactionAudit(detailState.token);
  }
}

async function loadSummary(token, { loadSide = true } = {}) {
  try {
    const path = withOwnerQuery(`/meetings/${token}/summary`);
    const res = await apiFetch(path);
    if (res.status === 404) {
      renderSummary("", null, { loadSide });
      return false;
    }
    if (!res.ok) throw new Error(res.statusText);
    const data = await res.json();
    const content = data.content || "";
    renderSummary(content, data.meta, { loadSide });
    return Boolean(content);
  } catch {
    renderSummary("", null, { loadSide });
    return false;
  }
}

function closeSummaryStreamConnection() {
  if (detailState.summaryStream) {
    detailState.summaryStream.close();
    detailState.summaryStream = null;
  }
}

function closeSummaryStream() {
  detailState.streamOpenSeq += 1;
  closeSummaryStreamConnection();
  stopTranscribePolling();
  detailState.streamBuffer = "";
  detailState.streamRenderScheduled = false;
  detailState.planCount = 0;
  stopSummaryTicker();
  const plan = document.getElementById("summary-plan");
  if (plan) {
    plan.innerHTML = "";
    plan.classList.add("hidden");
  }
}


function isViewportNearBottom() {
  return window.innerHeight + window.scrollY >= document.body.scrollHeight - 120;
}

function scheduleStreamRender() {
  // 增量到得很密，每片都全量渲染会卡；节流到 200ms 一次即可
  if (detailState.streamRenderScheduled) return;
  detailState.streamRenderScheduled = true;
  setTimeout(() => {
    detailState.streamRenderScheduled = false;
    const followBottom = isViewportNearBottom();
    $("#summary-content").innerHTML = renderMarkdown(detailState.streamBuffer);
    $("#summary-empty").classList.add("hidden");
    if (followBottom) window.scrollTo({ top: document.body.scrollHeight });
  }, 200);
}

function planItemHtml(item) {
  const expect = item.expect ? escapeHtml(item.expect) : "（未说明预期画面）";
  return `<li><span class="plan-time">${escapeHtml(item.timestamp || "")}</span>${expect}</li>`;
}

function renderPlanItems(items) {
  const list = $("#summary-plan");
  detailState.planCount = items.length;
  list.innerHTML = items.map(planItemHtml).join("");
  list.classList.toggle("hidden", items.length === 0);
}

function appendPlanItem(item) {
  const list = $("#summary-plan");
  list.insertAdjacentHTML("beforeend", planItemHtml(item));
  list.classList.remove("hidden");
  detailState.planCount = item.index || detailState.planCount + 1;
  paintSummaryProgress();
}

function formatLlmPoolHint(data) {
  const total = Number(data?.llm_slots_total);
  if (!Number.isFinite(total) || total <= 0) return "";
  const free = Number(data.llm_slots_free);
  const freeSafe = Number.isFinite(free) ? Math.max(0, free) : 0;
  const waiters = Number(data.llm_waiters);
  const waitPart =
    Number.isFinite(waiters) && waiters > 0 ? ` · ${waiters} 个在等槽` : "";
  return `大模型空闲 ${freeSafe}/${total}${waitPart}`;
}

function describeSummaryStatus(data) {
  const pool = formatLlmPoolHint(data);
  if (data.status === "QUEUED" || data.status === "PENDING") {
    if (pool) {
      return Number(data.llm_slots_free) <= 0
        ? `等待大模型空闲 · ${pool}`
        : `排队中 · ${pool}`;
    }
    return "排队中…";
  }
  const stage = data.stage || "生成中…";
  return pool ? `${stage} · ${pool}` : stage;
}

function summaryProgressSuffix() {
  const chars = detailState.streamBuffer.length;
  if (chars > 0) return ` · 已生成 ${chars} 字`;
  if (detailState.planCount > 0) return ` · 已挑出 ${detailState.planCount} 处`;
  if (!detailState.stageStartedAt) return "";
  // 读图 prefill 期间一分多钟不吐字，没有秒数会让人以为卡死
  const seconds = Math.round((Date.now() - detailState.stageStartedAt) / 1000);
  return seconds >= 5 ? ` · 已等待 ${seconds}s` : "";
}

function paintSummaryProgress() {
  if (!detailState.lastStatus) return;
  showSummaryProgress(true, {
    label: `${describeSummaryStatus(detailState.lastStatus)}${summaryProgressSuffix()}`,
  });
}

function stopSummaryTicker() {
  if (detailState.progressTicker) {
    clearInterval(detailState.progressTicker);
    detailState.progressTicker = null;
  }
  // 置空避免定时器最后一拍把已经隐藏的进度条重新画出来
  detailState.lastStatus = null;
  detailState.stageStartedAt = 0;
}

function applySummaryStatus(data) {
  detailState.summaryStatus = data.status || "";
  const generating = data.status === "QUEUED" || data.status === "GENERATING";
  $("#generate-summary-btn").disabled = generating;
  if (!generating) {
    // COMPLETED / FAILED / CANCELLED 等终态：关掉 SSE 与 ticker
    stopSummaryTicker();
    closeSummaryStreamConnection();
    return;
  }

  if (data.stage !== detailState.lastStatus?.stage) {
    detailState.stageStartedAt = Date.now();
  }
  detailState.lastStatus = data;
  if (!detailState.progressTicker) {
    detailState.progressTicker = setInterval(paintSummaryProgress, 1000);
  }
  paintSummaryProgress();
}

function isSummaryInProgress() {
  return detailState.summaryStatus === "QUEUED" || detailState.summaryStatus === "GENERATING";
}

async function recoverSummaryStream(token, seq) {
  if (seq !== detailState.streamOpenSeq || detailState.token !== token) return;
  try {
    const prog = await apiFetch(withOwnerQuery(`/meetings/${token}/summary/progress`));
    if (seq !== detailState.streamOpenSeq || detailState.token !== token) return;
    if (prog.status === 404) {
      $("#generate-summary-btn").disabled = false;
      showSummaryProgress(false);
      return;
    }
    if (!prog.ok) {
      $("#generate-summary-btn").disabled = false;
      return;
    }
    const data = await prog.json();
    applySummaryStatus(data);
    if (data.status === "COMPLETED") {
      await loadSummary(token);
      showSummaryProgress(false);
      $("#generate-summary-btn").disabled = false;
      return;
    }
    if (data.status === "FAILED") {
      showSummaryProgress(true, {
        label: `生成失败：${data.error_message || data.stage || "未知原因"}`,
        statusHint: data,
      });
      $("#generate-summary-btn").disabled = false;
      return;
    }
    if (data.status === "QUEUED" || data.status === "GENERATING") {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (seq !== detailState.streamOpenSeq || detailState.token !== token) return;
      openSummaryStream(token);
      return;
    }
    $("#generate-summary-btn").disabled = false;
  } catch {
    if (seq !== detailState.streamOpenSeq || detailState.token !== token) return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (seq !== detailState.streamOpenSeq || detailState.token !== token) return;
    openSummaryStream(token);
  }
}

async function openSummaryStream(token) {
  const seq = ++detailState.streamOpenSeq;
  closeSummaryStreamConnection();
  stopTranscribePolling();
  try {
    await ensureAccessTicket();
  } catch (e) {
    if (seq !== detailState.streamOpenSeq) return;
    $("#generate-summary-btn").disabled = false;
    showSummaryProgress(true, {
      label: `无法连接进度：${e.message || e}`,
    });
    return;
  }
  if (seq !== detailState.streamOpenSeq || detailState.token !== token) return;
  const source = new EventSource(
    withAccessTicketQuery(
      withOwnerQuery(`${API}/meetings/${token}/summary/stream`)
    )
  );
  detailState.summaryStream = source;
  const matches = () =>
    seq === detailState.streamOpenSeq &&
    detailState.token === token &&
    detailState.summaryStream === source;

  source.addEventListener("snapshot", (e) => {
    if (!matches()) return;
    const data = JSON.parse(e.data);
    renderPlanItems(data.plan_items || []);
    if (data.buffer) {
      // 中途打开页面时，先把已经生成的部分补齐
      detailState.streamBuffer = data.buffer;
      scheduleStreamRender();
    }
    applySummaryStatus(data);
  });

  source.addEventListener("status", (e) => {
    if (!matches()) return;
    applySummaryStatus(JSON.parse(e.data));
  });

  source.addEventListener("plan", (e) => {
    if (!matches()) return;
    appendPlanItem(JSON.parse(e.data));
  });

  source.addEventListener("plan_reset", () => {
    if (!matches()) return;
    renderPlanItems([]);
  });

  source.addEventListener("delta", (e) => {
    if (!matches()) return;
    // 正文开始输出，规划清单已完成使命
    renderPlanItems([]);
    detailState.streamBuffer += JSON.parse(e.data).text;
    scheduleStreamRender();
  });

  source.addEventListener("reset", () => {
    if (!matches()) return;
    detailState.streamBuffer = "";
    $("#summary-content").innerHTML = "";
  });

  source.addEventListener("done", (e) => {
    if (!matches()) return;
    const data = JSON.parse(e.data);
    detailState.streamBuffer = "";
    detailState.summaryStatus = "COMPLETED";
    renderPlanItems([]);
    stopSummaryTicker();
    closeSummaryStreamConnection();
    showSummaryProgress(false);
    $("#generate-summary-btn").disabled = false;
    renderSummary(data.content, data.meta);
  });

  source.addEventListener("failed", (e) => {
    if (!matches()) return;
    const data = JSON.parse(e.data);
    detailState.streamBuffer = "";
    detailState.summaryStatus = "FAILED";
    renderPlanItems([]);
    stopSummaryTicker();
    closeSummaryStreamConnection();
    detailState.lastStatus = { status: "FAILED", percent: 0, stage: data.message || "生成失败" };
    showSummaryProgress(true, {
      label: `生成失败：${data.message || "未知原因"}`,
      statusHint: detailState.lastStatus,
    });
    $("#generate-summary-btn").disabled = false;
  });

  source.onerror = () => {
    if (!matches()) return;
    closeSummaryStreamConnection();
    recoverSummaryStream(token, seq);
  };
}

async function generateSummary() {
  const token = detailState.token;
  if (!token) return;

  const btn = $("#generate-summary-btn");
  const mode = ($("#summary-run-mode")?.value || "FULL").toUpperCase();
  const force = mode !== "FULL" || Boolean(detailState.summaryMarkdown);

  // 下载后可能已在后台自动生成，重复 POST 只会干扰状态展示
  if (isSummaryInProgress()) {
    showSummaryProgress(true, { label: "已在生成中，请稍候…" });
    return;
  }
  try {
    const prog = await apiFetch(withOwnerQuery(`/meetings/${token}/summary/progress`));
    if (prog.ok) {
      const data = await prog.json();
      applySummaryStatus(data);
      if (data.status === "QUEUED" || data.status === "GENERATING") {
        openSummaryStream(token);
        return;
      }
    }
  } catch {
    /* 404 表示尚未排队，继续提交 */
  }

  btn.disabled = true;
  if (mode === "FULL" || mode === "WRITE") {
    $("#summary-content").innerHTML = "";
  }
  const modeLabel =
    {
      FULL: "完整生成",
      REDACT: "重新脱敏",
      WRITE: "重新成文",
      R2_SYNC: "同步 R2",
    }[mode] || mode;
  showSummaryProgress(true, {
    label: `已提交（${modeLabel}），排队中…`,
    statusHint: { status: "QUEUED", percent: 0, stage: "排队中" },
  });

  try {
    const res = await apiFetch(withOwnerQuery(`/meetings/${token}/summary`), {
      method: "POST",
      body: JSON.stringify({ force, mode }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || res.statusText);
    }
    openSummaryStream(token);
  } catch (e) {
    detailState.lastStatus = { status: "FAILED", percent: 0, stage: e.message };
    showSummaryProgress(true, {
      label: `提交失败：${e.message}`,
      statusHint: detailState.lastStatus,
    });
    btn.disabled = false;
  }
}
