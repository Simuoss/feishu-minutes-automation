/* 详情页入口：打开会议、分享、导出。 */

async function openDetail(minuteToken) {
  teardownDetailSync();
  closeSummaryStream();
  detailState.token = minuteToken;
  $("#detail-title").innerHTML = thinkingHtml();
  $("#detail-meta").textContent = "";
  $("#media-section").classList.add("hidden");
  window.VideoSubtitles?.detach();
  $("#media-players").innerHTML = "";
  $("#transcript-section").classList.add("hidden");
  $("#transcript-source-bar")?.classList.add("hidden");
  $("#transcript-scroll").innerHTML = "";
  $("#detail-tabs").classList.add("hidden");
  $("#summary-pane").classList.add("hidden");
  $("#transcript-pane").classList.add("hidden");
  showThinking($("#detail-empty"));
  $("#detail-empty").classList.remove("hidden");
  $("#generate-summary-btn").disabled = false;
  showSummaryProgress(false);
  renderSummary("", null, { loadSide: false });

  // 这些值必须在 await 之前就有初值。const 解构要等右边求完才离开暂时性死区，
  // 而求值过程里会渲染纪要；两边若都叫 hasSummary，就会报初始化前访问。
  let mediaElement = null;
  let summaryReady = false;
  let transcriptText = null;

  try {
    // 唯一硬门闩：本地元数据（title / media / has_transcript）
    const res = await apiFetch(withOwnerQuery(`/meetings/local/${minuteToken}`));
    if (!res.ok) throw new Error("本地资源不存在，请先下载该会议");
    const data = await res.json();

    $("#detail-title").textContent = data.title || minuteToken;
    document.title = `${data.title || minuteToken} · 飞书妙记`;

    const metaParts = [];
    if (data.duration_ms) metaParts.push(`时长 ${formatDuration(data.duration_ms)}`);
    if (data.downloaded_at) metaParts.push(`下载于 ${formatTime(data.downloaded_at)}`);
    metaParts.push(data.minute_token);
    $("#detail-meta").textContent = metaParts.join(" · ");
    $("#detail-empty").classList.add("hidden");

    const hasTranscript = Boolean(data.has_transcript);
    const hasMediaFiles = Boolean((data.media_files || []).length);
    if (hasTranscript) {
      detailState.fullTranscriptText = "";
      $("#transcript-scroll").innerHTML = thinkingHtml({ block: true });
      $("#transcript-section").classList.remove("hidden");
    }

    // 先拿访问票再并行拉媒体/纪要，避免 img 无 ticket 打到 401「需要管理员登录」
    const ticketP = ensureAccessTicket();
    const mediaP = ticketP.then(() => mountDetailMedia(data));
    const summaryP = ticketP.then(() =>
      loadSummary(minuteToken, { loadSide: false })
    );
    const transcriptP = hasTranscript
      ? fetchTranscriptText(minuteToken).catch((e) => {
          $("#transcript-scroll").innerHTML =
            `<p class="muted">转写加载失败：${escapeHtml(e.message || "")}</p>`;
          return null;
        })
      : Promise.resolve(null);
    const sideP = Promise.all([
      loadMetrics(minuteToken),
      loadRedactionAudit(minuteToken),
      loadMeetingSpeakers(minuteToken),
      hasTranscript ? loadTranscriptSource(minuteToken) : Promise.resolve(),
    ]);

    const loaded = await Promise.all([
      mediaP,
      summaryP,
      transcriptP,
      sideP,
    ]);
    mediaElement = loaded[0] || null;
    summaryReady = Boolean(loaded[1]);
    transcriptText = loaded[2];

    if (hasTranscript && transcriptText !== null) {
      applyTranscript(transcriptText, mediaElement);
    }

    document
      .querySelector('.tab-btn[data-tab="transcript"]')
      .classList.toggle("hidden", !hasTranscript);

    const hasContent = hasMediaFiles || hasTranscript || summaryReady;
    if (hasContent) {
      $("#detail-tabs").classList.remove("hidden");
      const deepLinked =
        typeof applyAgentDeepLink === "function" &&
        applyAgentDeepLink(switchDetailTab, { hasTranscript, hasSummary: summaryReady });
      if (!deepLinked) {
        switchDetailTab(summaryReady || !hasTranscript ? "summary" : "transcript");
      }
    }

    // 已有完成纪要时不挂空 SSE；仅生成中才跟随
    if (!summaryReady) {
      await maybeFollowSummaryStream(minuteToken);
    }

    if (!hasContent) {
      $("#detail-empty").classList.remove("hidden");
    }
  } catch (e) {
    $("#detail-title").textContent = "加载失败";
    $("#detail-empty").textContent = e.message;
    $("#detail-empty").classList.remove("hidden");
  }
}

$("#speaker-panel-list")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-save-speaker]");
  const row = btn?.closest(".speaker-row");
  if (row) saveSpeakerName(row);
});
$("#switch-to-asr-btn")?.addEventListener("click", () =>
  switchTranscriptSource("asr")
);
$("#switch-to-feishu-btn")?.addEventListener("click", () =>
  switchTranscriptSource("feishu")
);
$("#detail-title")?.addEventListener("dblclick", () => {
  const el = $("#detail-title");
  if (!el || !detailState.token || el.dataset.renaming === "1") return;
  if (el.querySelector(".thinking") || el.textContent === "加载失败") return;
  const current = (el.textContent || "").trim();
  startInlineRename(el, {
    value: current,
    onCommit: async (next) => {
      await renameMeetingTitle(detailState.token, next, detailState.ownerUserId);
      el.textContent = next;
      document.title = `${next} · 飞书妙记`;
    },
  });
});
$("#scroll-mode-btn").addEventListener("click", toggleScrollMode);
$("#generate-summary-btn").addEventListener("click", generateSummary);
$("#refresh-redaction-btn")?.addEventListener("click", () => {
  if (detailState.token) loadRedactionAudit(detailState.token);
});
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => switchDetailTab(btn.dataset.tab));
});
$("#copy-summary-btn").addEventListener("click", async () => {
  if (!detailState.summaryMarkdown) return;
  const btn = $("#copy-summary-btn");
  try {
    await navigator.clipboard.writeText(detailState.summaryMarkdown);
    setBtnContent(btn, "check-line", "已复制");
  } catch {
    setBtnContent(btn, "error-warning-line", "复制失败");
  }
  setTimeout(() => {
    setBtnContent(btn, "file-copy-line", "复制 Markdown");
  }, 1500);
});
$("#copy-transcript-btn").addEventListener("click", async () => {
  const text = detailState.fullTranscriptText;
  if (!text) return;
  const btn = $("#copy-transcript-btn");
  try {
    await navigator.clipboard.writeText(text);
    setBtnContent(btn, "check-line", "已复制");
  } catch {
    setBtnContent(btn, "error-warning-line", "复制失败");
  }
  setTimeout(() => {
    setBtnContent(btn, "file-copy-line", "复制全文");
  }, 1500);
});

window.addEventListener("beforeunload", () => {
  teardownDetailSync();
  closeSummaryStream();
});

async function exportSummary(format) {
  if (!detailState.token) return;
  try {
    await downloadWithAuth(
      `/meetings/${detailState.token}/export/summary?format=${format}`,
      `summary.${format}`
    );
  } catch (e) {
    alert(`导出失败：${e.message}`);
  }
}

async function exportTranscript(format) {
  if (!detailState.token) return;
  try {
    await downloadWithAuth(
      `/meetings/${detailState.token}/export/transcript?format=${format}`,
      `transcript.${format}`
    );
  } catch (e) {
    alert(`导出失败：${e.message}`);
  }
}

async function loadShareKeyOptions() {
  const select = $("#share-key-select");
  if (!select) return;
  const res = await apiFetch("/access-keys");
  if (!res.ok) return;
  const data = await res.json();
  const active = (data.items || []).filter((k) => k.status === "ACTIVE");
  select.innerHTML = active.length
    ? active
        .map(
          (k) =>
            `<option value="${k.id}">${escapeHtml(k.name)}（${escapeHtml(k.key_prefix)}…）</option>`
        )
        .join("")
    : `<option value="">暂无可用密钥，请先到密钥管理创建</option>`;
}

function syncShareModeUi() {
  const mode = $("#share-access-mode")?.value;
  const wrap = $("#share-key-field");
  if (wrap) wrap.classList.toggle("hidden", mode !== "KEY_REQUIRED");
}

async function refreshShareList() {
  const box = $("#share-list");
  if (!box || !detailState.token) return;
  const res = await apiFetch(withOwnerQuery(`/meetings/${detailState.token}/shares`));
  if (!res.ok) {
    box.innerHTML = `<p class="modal-hint">加载分享列表失败</p>`;
    return;
  }
  const data = await res.json();
  const items = data.items || [];
  if (!items.length) {
    box.innerHTML = `<p class="modal-hint">暂无分享链接</p>`;
    return;
  }
  box.innerHTML = items
    .map(
      (s) => `
      <div class="share-row" data-id="${s.id}">
        <div class="share-row-main">
          <code class="share-url">${escapeHtml(s.url)}</code>
          <p class="meeting-meta">${s.access_mode === "PUBLIC" ? "公开" : "需密钥"} · ${
            s.allow_export ? "可导出" : "不可导出"
          }</p>
        </div>
        <div class="share-row-actions">
          <button type="button" class="btn btn-sm" data-copy-share="${escapeHtml(s.url)}" title="复制">${btnContent("file-copy-line", "复制")}</button>
          <button type="button" class="btn btn-sm" data-revoke-share="${s.id}" title="吊销">${btnContent("link-unlink", "吊销")}</button>
        </div>
      </div>`
    )
    .join("");
}

async function openShareDialog() {
  $("#share-result")?.classList.add("hidden");
  await loadShareKeyOptions();
  syncShareModeUi();
  await refreshShareList();
  $("#share-dialog")?.classList.remove("hidden");
}

function closeShareDialog() {
  $("#share-dialog")?.classList.add("hidden");
}

async function createShare() {
  const access_mode = $("#share-access-mode").value;
  const allow_export = $("#share-allow-export").checked;
  const keySelect = $("#share-key-select");
  const access_key_id =
    access_mode === "KEY_REQUIRED" ? Number(keySelect?.value) || null : null;
  if (access_mode === "KEY_REQUIRED" && !access_key_id) {
    alert("请先创建并选择一把密钥");
    return;
  }
  const res = await apiFetch(withOwnerQuery(`/meetings/${detailState.token}/shares`), {
    method: "POST",
    body: JSON.stringify({ access_mode, allow_export, access_key_id }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    alert(typeof err.detail === "string" ? err.detail : "创建分享失败");
    return;
  }
  const data = await res.json();
  const keyLabel =
    access_mode === "KEY_REQUIRED" && keySelect?.selectedOptions?.[0]
      ? keySelect.selectedOptions[0].textContent.trim()
      : "";
  const keyPlain = access_key_id ? loadAccessKeyPlaintext(access_key_id) : "";
  const result = $("#share-result");
  result.classList.remove("hidden");
  result.innerHTML = shareResultCardHtml({
    url: data.url,
    title: "分享已就绪",
    keyPlain,
    keyHint:
      !keyPlain && keyLabel
        ? `需使用密钥：${keyLabel}。若本会话未创建过该密钥，明文仅在「密钥管理」创建时可见。`
        : "",
  });
  fillQrCode(result.querySelector("[data-share-qr]"), data.url, 160);
  result.querySelectorAll("[data-copy-text]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ok = await copyTextToClipboard(btn.dataset.copyText || "");
      if (ok) btn.querySelector(".btn-label") && (btn.querySelector(".btn-label").textContent = "已复制");
    });
  });
  await refreshShareList();
}

document.querySelectorAll("[data-export-summary]").forEach((btn) => {
  btn.addEventListener("click", () => exportSummary(btn.dataset.exportSummary));
});
document.querySelectorAll("[data-export-transcript]").forEach((btn) => {
  btn.addEventListener("click", () => exportTranscript(btn.dataset.exportTranscript));
});
$("#share-btn")?.addEventListener("click", openShareDialog);
$("#share-access-mode")?.addEventListener("change", syncShareModeUi);
$("#share-create-btn")?.addEventListener("click", createShare);
$("#share-dialog")?.addEventListener("click", async (e) => {
  if (e.target.closest("[data-close-dialog]")) {
    closeShareDialog();
    return;
  }
  const copy = e.target.closest("[data-copy-share]");
  if (copy) {
    await navigator.clipboard.writeText(copy.dataset.copyShare);
    return;
  }
  const revoke = e.target.closest("[data-revoke-share]");
  if (revoke) {
    if (!confirm("确定吊销该分享链接？")) return;
    await apiFetch(`/shares/${revoke.dataset.revokeShare}`, { method: "DELETE" });
    await refreshShareList();
  }
});

bindAdminNav();
checkAuth();

const _pageParams = new URLSearchParams(location.search);
const token = _pageParams.get("token")?.trim();
detailState.ownerUserId = (_pageParams.get("owner_user_id") || "").trim();
if (!token) {
  location.replace("/");
} else if (isSuperAdminView() && !detailState.ownerUserId) {
  alert("超级管理员查看会议详情时必须指定所属用户（请从全站列表进入）");
  location.replace("/");
} else {
  if (typeof initPassageAsk === "function") {
    initPassageAsk({
      storageKey: `ask:meeting:${token}`,
      roots: [
        {
          el: "#summary-content",
          kind: "SUMMARY",
          getText: () => detailState.summaryMarkdown || "",
        },
        {
          el: "#transcript-scroll",
          kind: "TRANSCRIPT",
          getText: () => detailState.fullTranscriptText || "",
        },
      ],
      askStream: async (body) =>
        apiFetch(withOwnerQuery(`/meetings/${detailState.token}/ask/stream`), {
          method: "POST",
          body: JSON.stringify(body),
        }),
    });
  }
  openDetail(token);
}
