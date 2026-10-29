/* 列表页入口：绑事件、启动。 */

$("#page-size").value = String(state.pageSize);
$("#sort-order").value = state.sortOrder;

$("#page-size").addEventListener("change", (e) => {
  const next = Number(e.target.value);
  state.pageSize = PAGE_SIZE_OPTIONS.includes(next) ? next : 20;
  localStorage.setItem(PAGE_SIZE_KEY, String(state.pageSize));
  applyLocalView({ resetPage: true });
});
$("#sort-order").addEventListener("change", (e) => {
  state.sortOrder = e.target.value;
  applyLocalView({ resetPage: true });
});
$("#search-btn").addEventListener("click", () => applyLocalView({ resetPage: true }));
$("#refresh-btn").addEventListener("click", () => {
  if (state.syncing) {
    setStatus(isSuperAdminView() ? "正在加载全站，请稍候…" : "正在同步云端，请稍候…");
    return;
  }
  refreshFromCloud();
});
$("#search-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") applyLocalView({ resetPage: true });
});
bindMultiSelect("status-filter", {
  options: STATUS_FILTER_OPTIONS,
  onChange: () => applyLocalView({ resetPage: true }),
});
$("#source-filter")?.addEventListener("change", () => applyLocalView({ resetPage: true }));
bindFilterTagClicks($("#owner-filter-tags"), () => applyLocalView({ resetPage: true }));
$("#import-btn")?.addEventListener("click", openImportDialog);
$("#import-confirm")?.addEventListener("click", confirmImport);
$("#import-dialog")?.addEventListener("click", (e) => {
  if (e.target.closest("[data-close-dialog]")) closeImportDialog();
});
$("#select-all-btn").addEventListener("click", selectAllVisible);
$("#download-btn").addEventListener("click", downloadSelected);
$("#batch-summary-btn").addEventListener("click", batchGenerateSummaries);
$("#catchup-summary-btn")?.addEventListener("click", catchupMissingSummaries);
$("#share-selected-btn").addEventListener("click", shareSelected);
$("#export-selected-btn")?.addEventListener("click", exportSelected);
$("#export-batch-confirm")?.addEventListener("click", confirmExportSelected);
$("#export-batch-dialog")?.addEventListener("click", (e) => {
  if (e.target.closest("[data-close-dialog]")) closeExportBatchDialog();
});
$("#share-batch-access-mode").addEventListener("change", syncShareBatchModeUi);
$("#share-batch-confirm").addEventListener("click", confirmShareSelected);
$("#share-batch-dialog").addEventListener("click", (e) => {
  if (e.target.closest("[data-close-dialog]")) closeShareBatchDialog();
});
$("#share-batch-result-dialog")?.addEventListener("click", (e) => {
  if (e.target.closest("[data-close-batch-result]")) closeShareBatchResultDialog();
});

$("#download-batch-confirm").addEventListener("click", async () => {
  const plan = state.pendingBatchDownload;
  const redownload_media = $("#download-redownload-media").checked;
  const redownload_transcript = $("#download-redownload-transcript").checked;
  closeDownloadBatchDialog();
  if (!plan) return;
  await runBatchDownload({
    items: plan.items,
    tokens: plan.tokens,
    redownload_media,
    redownload_transcript,
  });
});

$("#download-batch-dialog").addEventListener("click", (e) => {
  if (e.target.closest("[data-close-dialog]")) closeDownloadBatchDialog();
});

$("#summary-batch-keep").addEventListener("click", async () => {
  const plan = state.pendingBatchSummary;
  closeSummaryBatchDialog();
  if (!plan) return;
  await runBatchSummary({
    items: plan.missing,
    force: false,
  });
});

$("#summary-batch-force").addEventListener("click", async () => {
  const plan = state.pendingBatchSummary;
  closeSummaryBatchDialog();
  if (!plan) return;
  await runBatchSummary({
    items: [...plan.missing, ...plan.existing],
    force: true,
  });
});

$("#summary-batch-dialog").addEventListener("click", (e) => {
  if (e.target.closest("[data-close-dialog]")) closeSummaryBatchDialog();
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("#download-batch-dialog").classList.contains("hidden")) {
    closeDownloadBatchDialog();
    return;
  }
  if (!$("#summary-batch-dialog").classList.contains("hidden")) {
    closeSummaryBatchDialog();
    return;
  }
  if (!$("#share-batch-result-dialog")?.classList.contains("hidden")) {
    closeShareBatchResultDialog();
    return;
  }
  if (!$("#share-batch-dialog").classList.contains("hidden")) {
    closeShareBatchDialog();
    return;
  }
  if (!$("#export-batch-dialog")?.classList.contains("hidden")) {
    closeExportBatchDialog();
  }
});

$("#next-page").addEventListener("click", () => {
  const pageCount = Math.max(1, Math.ceil(state.filteredTotal / state.pageSize) || 1);
  if (state.pageIndex + 1 >= pageCount) return;
  state.pageIndex += 1;
  applyLocalView();
});

$("#prev-page").addEventListener("click", () => {
  if (state.pageIndex <= 0) return;
  state.pageIndex -= 1;
  applyLocalView();
});

async function bootListPage() {
  const bootParams = new URLSearchParams(location.search);
  let authError = null;
  if (bootParams.get("auth") === "error") {
    authError = bootParams.get("msg") || "授权失败，请重试";
    try {
      authError = decodeURIComponent(authError);
    } catch {
      /* keep */
    }
  }
  const sso = await finalizeSsoLoginFromQuery();
  if (!sso.ok) return;

  showCachedListFirst();
  await checkAuth({ onMissingScopes: showMissingScopeWarning });
  if (typeof maybePromptDisplayName === "function") {
    maybePromptDisplayName();
  }
  let autoSync = true;
  if (!isSuperAdminView()) {
    try {
      const me = await apiFetch("/auth/me");
      if (me.ok) {
        const profile = await me.json();
        autoSync = profile.auto_sync_enabled !== false;
      }
    } catch {
      autoSync = true;
    }
  }
  if (!autoSync) {
    if (!state.allItems.length) applyLocalView({ resetPage: true });
    setStatus("已关闭自动同步。点「刷新」拉取列表，点「同步选中」才会下载。");
  } else if (authError) {
    showAuthFailure(authError);
    await refreshFromCloud();
    showAuthFailure(authError);
  } else {
    refreshFromCloud();
  }
  setInterval(refreshSummaryBadges, 8000);
  bindAdminNav();
}

bootListPage();
