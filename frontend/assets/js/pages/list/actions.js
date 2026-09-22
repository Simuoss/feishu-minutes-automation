/* 列表页：下载、补跑纪要、批量分享与导出。 */

async function downloadOne(token, options = {}) {
  const owner = options.owner_user_id;
  if (isSuperAdminView() && (owner == null || owner === "")) {
    throw new Error("缺少会议归属，无法代为同步");
  }
  const qs = ["sync=true"];
  if (owner != null && owner !== "") {
    qs.push(`owner_user_id=${encodeURIComponent(owner)}`);
  }
  const res = await apiFetch(`/meetings/download?${qs.join("&")}`, {
    method: "POST",
    body: JSON.stringify({
      minute_tokens: [token],
      skip_if_completed: options.skip_if_completed !== false,
      redownload_media: Boolean(options.redownload_media),
      redownload_transcript: Boolean(options.redownload_transcript),
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || res.statusText);
  }
  const data = await res.json();
  return data.results[0];
}

function closeDownloadBatchDialog() {
  $("#download-batch-dialog").classList.add("hidden");
  state.pendingBatchDownload = null;
}

function openDownloadBatchDialog(plan) {
  state.pendingBatchDownload = plan;
  $("#download-redownload-media").checked = false;
  $("#download-redownload-transcript").checked = false;
  $("#download-batch-msg").textContent =
    `选中 ${plan.tokens.length} 个会议，其中 ${plan.localCount} 个已同步到本地。` +
    `可勾选是否覆盖已有音视频/转写；未勾选则保留本地文件，只下载尚未同步的会议。`;
  $("#download-batch-dialog").classList.remove("hidden");
}

async function runBatchDownload({
  items,
  tokens,
  redownload_media = false,
  redownload_transcript = false,
} = {}) {
  if (!(items && items.length) && !(tokens && tokens.length)) return;

  hideScopeBanner();
  $("#download-btn").disabled = true;
  $("#select-all-btn").disabled = true;
  $("#batch-summary-btn").disabled = true;
  $("#share-selected-btn").disabled = true;

  const jobs = (items && items.length
    ? items
    : (tokens || []).map(
        (token) => findItemByTokenOwner(token) || { minute_token: token }
      )
  ).map((item) => ({
    token: item.minute_token,
    ownerId: ownerUserIdFromItem(item),
  }));

  jobs.forEach(({ token, ownerId }) => {
    setItemProgress(token, { percent: 0, stage: "排队中", status: "pending" }, ownerId);
  });

  const failed = [];
  let scopeShown = false;
  let completed = 0;
  let cursor = 0;

  const markCompleted = (token, ownerId) => {
    setItemProgress(token, { percent: 100, stage: "下载完成", status: "completed" }, ownerId);
    const row = findItemByTokenOwner(token, ownerId);
    if (row) {
      row.is_local = true;
      row.local_status = "COMPLETED";
    }
    completed += 1;
  };

  const waitUntilDownloadSettled = async (token, ownerId) => {
    const key = progressItemKey(token, ownerId);
    const deadline = Date.now() + 30 * 60 * 1000;
    while (Date.now() < deadline) {
      const progress = state.downloadProgress[key];
      if (progress && (progress.status === "completed" || progress.status === "failed")) {
        return progress;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    return state.downloadProgress[key] || { status: "failed", stage: "下载超时" };
  };

  const runOne = async ({ token, ownerId }) => {
    setItemProgress(token, { percent: 0, stage: "准备下载", status: "downloading" }, ownerId);
    startProgressPolling(token, ownerId);
    try {
      const result = await downloadOne(token, {
        skip_if_completed: true,
        redownload_media,
        redownload_transcript,
        owner_user_id: ownerId,
      });
      if (result.status === "COMPLETED") {
        stopProgressPolling(token, ownerId);
        markCompleted(token, ownerId);
      } else if (result.status === "FAILED") {
        stopProgressPolling(token, ownerId);
        setItemProgress(
          token,
          {
            percent: state.downloadProgress[progressItemKey(token, ownerId)]?.percent ?? 0,
            stage: "下载失败",
            status: "failed",
          },
          ownerId
        );
        failed.push(result);
        if (!scopeShown && showScopeError(result)) scopeShown = true;
      } else {
        // DOWNLOADING：依赖 progress batch 轮询直到终态
        const progress = await waitUntilDownloadSettled(token, ownerId);
        stopProgressPolling(token, ownerId);
        if (progress.status === "completed") {
          markCompleted(token, ownerId);
        } else {
          setItemProgress(
            token,
            {
              percent: progress.percent ?? 0,
              stage: progress.stage || "下载失败",
              status: "failed",
            },
            ownerId
          );
          const fail = {
            minute_token: token,
            status: "FAILED",
            error_message: progress.error_message || progress.stage || "下载失败",
          };
          failed.push(fail);
          if (!scopeShown && showScopeError(fail)) scopeShown = true;
        }
      }
    } catch (e) {
      stopProgressPolling(token, ownerId);
      setItemProgress(token, { percent: 0, stage: "下载失败", status: "failed" }, ownerId);
      failed.push({ minute_token: token, status: "FAILED", error_message: e.message });
    } finally {
      setStatus(
        `下载中 ${completed + failed.length}/${jobs.length}` +
          (failed.length ? `，失败 ${failed.length}` : "")
      );
    }
  };

  try {
    setStatus(`开始下载（并发 ${DOWNLOAD_CONCURRENCY}）…`);
    const workers = Array.from(
      { length: Math.min(DOWNLOAD_CONCURRENCY, jobs.length) },
      async () => {
        while (cursor < jobs.length) {
          const index = cursor;
          cursor += 1;
          await runOne(jobs[index]);
        }
      }
    );
    await Promise.all(workers);

    if (failed.length) {
      const first = failed[0];
      if (!scopeShown && showScopeError(first)) scopeShown = true;
      applyLocalView();
      setStatus(`完成，${failed.length} 个失败。${scopeShown ? "请按上方提示开通权限或重新登录。" : ""}`);
    } else {
      state.selected.clear();
      applyLocalView();
      setStatus("全部下载完成");
    }
    saveListCache(state.allItems);
  } catch (e) {
    setStatus(`下载失败：${e.message}`);
  } finally {
    jobs.forEach(({ token, ownerId }) => stopProgressPolling(token, ownerId));
    updateDownloadBtn();
    $("#select-all-btn").disabled = false;
  }
}

async function downloadSelected() {
  const items = selectedMeetingItems();
  if (!items.length) return;

  const tokens = items.map((item) => item.minute_token);
  const localCount = items.filter(canViewLocal).length;

  if (localCount > 0) {
    openDownloadBatchDialog({ items, tokens, localCount });
    return;
  }

  await runBatchDownload({ items, tokens });
}

function selectAllVisible() {
  const keys = state.items.map(listItemKey).filter(Boolean);
  if (!keys.length) return;
  const allSelected = keys.every((key) => state.selected.has(key));
  if (allSelected) {
    keys.forEach((key) => state.selected.delete(key));
  } else {
    keys.forEach((key) => state.selected.add(key));
  }
  renderList();
  updateDownloadBtn();
}

function closeSummaryBatchDialog() {
  $("#summary-batch-dialog").classList.add("hidden");
  state.pendingBatchSummary = null;
}

function openSummaryBatchDialog(plan) {
  state.pendingBatchSummary = plan;
  const missing = plan.missing.length;
  const existing = plan.existing.length;
  const skipped = plan.inFlight.length;
  const parts = [
    `选中 ${plan.localCount} 个已下载会议`,
    `其中 ${existing} 个已有纪要`,
    `${missing} 个尚无纪要`,
  ];
  if (skipped) parts.push(`${skipped} 个正在生成中将跳过`);
  $("#summary-batch-msg").textContent =
    `${parts.join("，")}。可选择保留已有纪要，或对已有纪要的会议重新生成（会覆盖现有内容）。`;
  $("#summary-batch-dialog").classList.remove("hidden");
}

function classifyBatchSummaryTargets(items) {
  const missing = [];
  const existing = [];
  const inFlight = [];
  for (const item of items) {
    const status = normalizeSummaryStatus(item.summary_status);
    if (status === "QUEUED" || status === "GENERATING") {
      inFlight.push(item);
    } else if (status === "READY") {
      existing.push(item);
    } else {
      // NONE / FAILED 都当作需要生成
      missing.push(item);
    }
  }
  return { missing, existing, inFlight, localCount: items.length };
}

async function enqueueSummary(item, force) {
  const token = typeof item === "string" ? item : item.minute_token;
  const owner = typeof item === "string" ? null : ownerUserIdFromItem(item);
  const qs = owner != null ? `?owner_user_id=${encodeURIComponent(owner)}` : "";
  const res = await apiFetch(`/meetings/${token}/summary${qs}`, {
    method: "POST",
    body: JSON.stringify({ force }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const detail = err.detail;
    throw new Error(
      typeof detail === "string" ? detail : detail?.message || res.statusText
    );
  }
  return res.json();
}

async function runBatchSummary({ items, tokens, force }) {
  const targets = items
    || (tokens || []).map((token) => state.allItems.find((row) => row.minute_token === token) || { minute_token: token });
  if (!targets.length) {
    setStatus("没有需要生成的会议");
    return;
  }

  const btn = $("#batch-summary-btn");
  btn.disabled = true;
  const catchupBtn = $("#catchup-summary-btn");
  if (catchupBtn) catchupBtn.disabled = true;
  $("#download-btn").disabled = true;
  $("#select-all-btn").disabled = true;
  $("#share-selected-btn").disabled = true;

  let ok = 0;
  let failed = 0;
  const errors = [];

  try {
    for (let i = 0; i < targets.length; i += 1) {
      const item = targets[i];
      const token = item.minute_token;
      setStatus(`正在提交纪要 ${i + 1}/${targets.length}…`);
      try {
        await enqueueSummary(item, force);
        ok += 1;
        const row = findItemByTokenOwner(token, ownerUserIdFromItem(item));
        if (row) row.summary_status = "QUEUED";
      } catch (e) {
        failed += 1;
        errors.push(`${token}: ${e.message}`);
      }
    }

    saveListCache(state.allItems);
    applyLocalView();
    if (failed) {
      setStatus(
        `已提交 ${ok} 个，失败 ${failed} 个。${errors[0] || ""}` +
          (force ? "（重新生成）" : "（仅缺失）")
      );
    } else {
      setStatus(
        force
          ? `已提交 ${ok} 个纪要任务（含重新生成），可在列表徽章查看进度`
          : `已提交 ${ok} 个纪要任务，可在列表徽章查看进度`
      );
    }
  } finally {
    updateDownloadBtn();
    $("#select-all-btn").disabled = false;
  }
}

async function batchGenerateSummaries() {
  const locals = selectedLocalItems();
  if (!locals.length) {
    setStatus("请先选中已下载到本地的会议");
    return;
  }

  const plan = classifyBatchSummaryTargets(locals);
  if (!plan.missing.length && !plan.existing.length) {
    setStatus(
      plan.inFlight.length
        ? `选中的 ${plan.inFlight.length} 个会议已在生成中，无需重复提交`
        : "没有可生成纪要的会议"
    );
    return;
  }

  if (plan.existing.length) {
    openSummaryBatchDialog(plan);
    return;
  }

  await runBatchSummary({
    items: plan.missing,
    force: false,
  });
}

async function catchupMissingSummaries() {
  const missing = missingSummaryLocals();
  if (!missing.length) {
    setStatus("没有已下载但未生成纪要的会议");
    return;
  }
  await runBatchSummary({ items: missing, force: false });
}

async function catchupOneSummary(token, ownerId) {
  const row = findItemByTokenOwner(token, ownerId);
  const item = row || { minute_token: token, owner_id: ownerId };
  try {
    setStatus(`正在补跑 ${meetingTitle(item)}…`);
    await enqueueSummary(item, false);
    if (row) row.summary_status = "QUEUED";
    saveListCache(state.allItems);
    applyLocalView();
    setStatus("已提交补跑，可在列表徽章查看进度");
  } catch (e) {
    setStatus(`补跑失败：${e.message}`);
  }
}

function showAuthFailure(message) {
  const banner = $("#auth-banner");
  const text = banner.querySelector("span");
  banner.classList.remove("hidden");
  if (text) text.textContent = `登录失败：${message}`;
  setStatus(`登录失败：${message}`);
}

function syncShareBatchModeUi() {
  const mode = $("#share-batch-access-mode")?.value;
  const wrap = $("#share-batch-key-field");
  if (wrap) wrap.classList.toggle("hidden", mode !== "KEY_REQUIRED");
}

async function loadShareBatchKeyOptions() {
  const select = $("#share-batch-key-select");
  if (!select) return;
  const res = await apiFetch("/access-keys");
  if (!res.ok) {
    select.innerHTML = `<option value="">加载密钥失败</option>`;
    return;
  }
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

function closeShareBatchDialog() {
  $("#share-batch-dialog").classList.add("hidden");
}

const EXPORT_BATCH_LIMIT = 50;

function closeExportBatchDialog() {
  $("#export-batch-dialog")?.classList.add("hidden");
}

function exportSelected() {
  const items = selectedLocalItems();
  if (!items.length) {
    setStatus("请先选中已下载到本地的会议");
    return;
  }
  const capped = items.length > EXPORT_BATCH_LIMIT;
  const shown = capped ? EXPORT_BATCH_LIMIT : items.length;
  $("#export-batch-msg").textContent = capped
    ? `已选 ${items.length} 场，一次最多 ${EXPORT_BATCH_LIMIT} 场，将导出前 ${shown} 场。`
    : `将导出已选中的 ${shown} 场本地会议。`;
  $("#export-batch-dialog").classList.remove("hidden");
}

async function confirmExportSelected() {
  const items = selectedLocalItems().slice(0, EXPORT_BATCH_LIMIT);
  const include_summary = $("#export-include-summary")?.checked ?? true;
  const include_transcript = $("#export-include-transcript")?.checked ?? true;
  if (!include_summary && !include_transcript) {
    setStatus("至少勾选纪要或转写其中一项");
    return;
  }
  closeExportBatchDialog();
  const btn = $("#export-selected-btn");
  if (btn) btn.disabled = true;
  try {
    setStatus(`正在打包 ${items.length} 场会议…`);
    await downloadWithAuth("/meetings/export/batch", "会议导出.zip", {
      method: "POST",
      body: JSON.stringify({
        items: items.map((item) => ({
          minute_token: item.minute_token,
          owner_user_id: ownerUserIdFromItem(item),
        })),
        include_summary,
        include_transcript,
        summary_format: $("#export-summary-format")?.value || "md",
        transcript_format: $("#export-transcript-format")?.value || "txt",
      }),
    });
    setStatus(`已导出 ${items.length} 场会议`);
  } catch (err) {
    setStatus(err.message || "导出失败");
  } finally {
    updateDownloadBtn();
  }
}

async function openShareBatchDialog(items) {
  $("#share-batch-msg").textContent = `将为已选中的 ${items.length} 个本地会议创建/复用分享链接。`;
  await loadShareBatchKeyOptions();
  syncShareBatchModeUi();
  $("#share-batch-dialog").classList.remove("hidden");
}

function shareLineForItem(item, url) {
  const title = meetingTitle(item);
  const time = item.create_time ? formatTime(item.create_time) || String(item.create_time) : "时间未知";
  return `${title} ${time} ${url}`;
}

async function shareSelected() {
  const items = selectedLocalItems();
  if (!items.length) {
    setStatus("请先选中已下载到本地的会议");
    return;
  }
  await openShareBatchDialog(items);
}

function closeShareBatchResultDialog() {
  $("#share-batch-result-dialog")?.classList.add("hidden");
}

function showShareBatchResult({ lines, failed, firstUrl, keyHint, keyPlain }) {
  const dialog = $("#share-batch-result-dialog");
  if (!dialog) return;
  $("#share-batch-result-msg").textContent = failed.length
    ? `成功 ${lines.length} 条，失败 ${failed.length} 条`
    : `已生成 ${lines.length} 条分享链接`;
  const card = $("#share-batch-result-card");
  if (firstUrl) {
    card.innerHTML = shareResultCardHtml({
      url: firstUrl,
      title: lines.length > 1 ? "第一条链接（可扫码）" : "分享已就绪",
      keyPlain: keyPlain || null,
      keyHint: keyHint || "",
    });
    fillQrCode(card.querySelector("[data-share-qr]"), firstUrl, 160);
    card.querySelectorAll("[data-copy-text]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await copyTextToClipboard(btn.dataset.copyText || "");
      });
    });
  } else {
    card.innerHTML = "";
  }
  const list = $("#share-batch-result-list");
  const okItems = lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("");
  const failItems = failed
    .map((line) => `<li class="login-error">${escapeHtml(line)}</li>`)
    .join("");
  list.innerHTML = okItems + failItems;
  const copyAll = $("#share-batch-copy-all");
  if (copyAll) {
    copyAll.onclick = async () => {
      const ok = await copyTextToClipboard(lines.join("\n"));
      if (ok) setStatus(`已复制 ${lines.length} 条分享链接`);
    };
  }
  dialog.classList.remove("hidden");
}

async function confirmShareSelected() {
  const items = selectedLocalItems();
  if (!items.length) {
    closeShareBatchDialog();
    setStatus("请先选中已下载到本地的会议");
    return;
  }

  const access_mode = $("#share-batch-access-mode").value;
  const allow_export = $("#share-batch-allow-export").checked;
  const keySelect = $("#share-batch-key-select");
  const access_key_id =
    access_mode === "KEY_REQUIRED" ? Number(keySelect?.value) || null : null;
  if (access_mode === "KEY_REQUIRED" && !access_key_id) {
    alert("请先创建并选择一把密钥");
    return;
  }
  const keyLabel =
    access_mode === "KEY_REQUIRED" && keySelect?.selectedOptions?.[0]
      ? keySelect.selectedOptions[0].textContent.trim()
      : "";

  closeShareBatchDialog();

  const btn = $("#share-selected-btn");
  btn.disabled = true;
  try {
    setStatus(`正在批量准备 ${items.length} 个分享链接…`);
    const res = await apiFetch("/shares/batch", {
      method: "POST",
      body: JSON.stringify({
        items: items.map((item) => ({
          minute_token: item.minute_token,
          owner_user_id: ownerUserIdFromItem(item),
        })),
        access_mode,
        allow_export,
        access_key_id: access_mode === "KEY_REQUIRED" ? access_key_id : null,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(typeof err.detail === "string" ? err.detail : "批量分享失败");
    }
    const data = await res.json();
    // 云端列表的 owner_id 是飞书账号，接口回的是本地用户 id；两种 key 都建上，避免对不上当成没链接
    const byOwnerToken = new Map();
    const byToken = new Map();
    for (const row of data.items || []) {
      if (row.owner_user_id != null && row.minute_token) {
        byOwnerToken.set(
          progressItemKey(row.minute_token, row.owner_user_id),
          row
        );
      }
      if (row.minute_token) byToken.set(String(row.minute_token), row);
    }
    const lines = [];
    const failed = [];
    let firstUrl = "";
    for (const item of items) {
      const row =
        byOwnerToken.get(
          progressItemKey(item.minute_token, ownerUserIdFromItem(item))
        ) || byToken.get(String(item.minute_token));
      if (row?.url) {
        if (!firstUrl) firstUrl = row.url;
        lines.push(shareLineForItem(item, row.url));
      } else {
        failed.push(`${meetingTitle(item)}：${row?.error || "未返回分享链接"}`);
      }
    }

    if (!lines.length) {
      setStatus(`分享失败：${failed[0] || "没有可用链接"}`);
      return;
    }

    const text = lines.join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setStatus(
        failed.length
          ? `已复制 ${lines.length} 条分享链接，${failed.length} 个失败`
          : `已复制 ${lines.length} 条分享链接（课程名 + 时间 + 链接）`
      );
    } catch {
      setStatus(`已生成 ${lines.length} 条分享链接`);
    }
    const keyPlain =
      access_mode === "KEY_REQUIRED" ? loadAccessKeyPlaintext(access_key_id) : "";
    showShareBatchResult({
      lines,
      failed,
      firstUrl,
      keyPlain,
      keyHint:
        !keyPlain && keyLabel
          ? `需使用密钥：${keyLabel}。本会话未缓存明文（仅刚创建的密钥可一键复制）。`
          : "",
    });
  } catch (e) {
    setStatus(`分享失败：${e.message}`);
  } finally {
    updateDownloadBtn();
  }
}
