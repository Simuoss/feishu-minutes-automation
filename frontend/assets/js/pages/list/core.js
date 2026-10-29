/* 列表页：状态、筛选、渲染。同步 / 导入 / 批量操作在旁边几个文件。 */

if (!requireAdminPage()) throw new Error("redirecting to login");

function listCacheKey() {
  return isSuperAdminView() ? "minutes_list_cache_super_v1" : "minutes_list_cache_v1";
}
const PAGE_SIZE_KEY = "minutes_page_size";
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
// 飞书 search 单次最多 30；进页/刷新时按这个粒度拉完整个时间窗
const CLOUD_PAGE_SIZE = 30;
const DOWNLOAD_CONCURRENCY = 5;

function loadPageSize() {
  const raw = Number(localStorage.getItem(PAGE_SIZE_KEY));
  return PAGE_SIZE_OPTIONS.includes(raw) ? raw : 20;
}

const state = {
  allItems: [],
  items: [],
  selected: new Set(),
  pageIndex: 0,
  pageSize: loadPageSize(),
  filteredTotal: 0,
  downloadProgress: {},
  progressItems: new Map(),
  progressBatchTimer: null,
  sortOrder: "desc",
  syncing: false,
  lastSyncedAt: null,
  pendingBatchSummary: null,
  pendingBatchDownload: null,
};

function meetingTitle(item) {
  return item.title || item.display_info || item.description || item.minute_token || "未命名会议";
}

function meetingMetaParts(item) {
  const parts = [];
  if (item.create_time) parts.push(formatTime(item.create_time));
  const duration = item.duration_ms ? formatDuration(item.duration_ms) : item.duration_text;
  if (duration) parts.push(duration);
  if (item.owner_name) parts.push(`所有者 ${item.owner_name}`);
  else if (item.owner_id) parts.push(`所有者 ${item.owner_id}`);
  if (item.note_id != null) parts.push(`note ${item.note_id}`);
  parts.push(item.minute_token);
  return parts.filter(Boolean);
}

function meetingExtraLine(item) {
  if (item.keywords) return `关键词：${item.keywords}`;
  return "";
}

function meetingLink(item) {
  return item.url || item.app_link || "";
}

function openMeeting(token, ownerId) {
  let url = `/meeting.html?token=${encodeURIComponent(token)}`;
  if (isSuperAdminView() && ownerId != null && ownerId !== "") {
    url += `&owner_user_id=${encodeURIComponent(ownerId)}`;
  }
  location.href = url;
}

function progressItemKey(token, ownerId) {
  return ownerId != null && ownerId !== "" ? `${ownerId}:${token}` : String(token);
}

function ownerUserIdFromItem(item) {
  const raw = item?.owner_id ?? item?.owner_user_id;
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function listItemKey(item) {
  if (!item) return "";
  return isSuperAdminView()
    ? progressItemKey(item.minute_token, ownerUserIdFromItem(item))
    : String(item.minute_token || "");
}

function findItemByTokenOwner(token, ownerId) {
  if (isSuperAdminView() && ownerId != null && ownerId !== "") {
    const want = Number(ownerId);
    const hit = state.allItems.find(
      (item) => item.minute_token === token && ownerUserIdFromItem(item) === want
    );
    if (hit) return hit;
  }
  return state.allItems.find((item) => item.minute_token === token);
}

function findMeetingRow(token, ownerId) {
  const rows = document.querySelectorAll(".meeting-item");
  const wantOwner = ownerId != null && ownerId !== "" ? String(ownerId) : "";
  let fallback = null;
  for (const row of rows) {
    if (row.dataset.token !== token) continue;
    if (!fallback) fallback = row;
    if (wantOwner && row.dataset.owner === wantOwner) return row;
  }
  return fallback;
}

function itemProgressBlock(itemOrToken, ownerId) {
  const item = typeof itemOrToken === "object" && itemOrToken ? itemOrToken : null;
  const token = item ? item.minute_token : itemOrToken;
  const owner = item ? ownerUserIdFromItem(item) : ownerId;
  const summary = item ? normalizeSummaryStatus(item.summary_status) : "";
  if (summary === "READY" || summary === "FAILED") return "";
  const key = progressItemKey(token, owner);
  const p = state.downloadProgress[key];
  if (!p) return "";
  const statusClass =
    p.status === "failed" ? "is-failed" : p.status === "completed" ? "is-done" : "is-active";
  return `
    <div class="item-progress ${statusClass}" data-progress="${escapeHtml(key)}">
      <div class="item-progress-bar"><div class="item-progress-fill" style="width:${p.percent}%"></div></div>
      <p class="item-progress-label">${escapeHtml(p.stage || "")}${p.percent != null ? ` · ${p.percent}%` : ""}</p>
    </div>
  `;
}

function setItemProgress(token, progress, ownerId) {
  const key = progressItemKey(token, ownerId);
  state.downloadProgress[key] = progress;
  const row = findMeetingRow(token, ownerId);
  if (!row) return;
  let block = row.querySelector("[data-progress]");
  if (!block) {
    const body = row.querySelector(".meeting-body");
    if (body) body.insertAdjacentHTML("beforeend", itemProgressBlock(token, ownerId));
    block = row.querySelector("[data-progress]");
  }
  if (!block) return;
  const statusClass =
    progress.status === "failed" ? "is-failed" : progress.status === "completed" ? "is-done" : "is-active";
  block.className = `item-progress ${statusClass}`;
  const fill = block.querySelector(".item-progress-fill");
  const label = block.querySelector(".item-progress-label");
  if (fill) fill.style.width = `${progress.percent ?? 0}%`;
  if (label) {
    label.textContent = `${progress.stage || ""}${progress.percent != null ? ` · ${progress.percent}%` : ""}`;
  }
}

function clearItemProgress(token, ownerId) {
  const key = progressItemKey(token, ownerId);
  delete state.downloadProgress[key];
  const row = findMeetingRow(token, ownerId);
  row?.querySelector("[data-progress]")?.remove();
}

async function pollDownloadProgressBatch() {
  const items = [...state.progressItems.values()];
  if (!items.length) {
    if (state.progressBatchTimer) {
      clearInterval(state.progressBatchTimer);
      state.progressBatchTimer = null;
    }
    return;
  }
  try {
    const res = await apiFetch("/meetings/download/progress/batch", {
      method: "POST",
      body: JSON.stringify({ items }),
    });
    if (!res.ok) return;
    const data = await res.json();
    for (const item of data.items || []) {
      setItemProgress(item.minute_token, item, item.owner_user_id);
    }
  } catch {
    /* ignore */
  }
}

function startProgressPolling(token, ownerId) {
  const key = progressItemKey(token, ownerId);
  state.progressItems.set(key, {
    minute_token: token,
    owner_user_id: ownerId != null && ownerId !== "" ? Number(ownerId) : null,
  });
  if (state.progressBatchTimer) return;
  state.progressBatchTimer = setInterval(pollDownloadProgressBatch, 1200);
  pollDownloadProgressBatch();
}

function stopProgressPolling(token, ownerId) {
  state.progressItems.delete(progressItemKey(token, ownerId));
  if (!state.progressItems.size && state.progressBatchTimer) {
    clearInterval(state.progressBatchTimer);
    state.progressBatchTimer = null;
  }
}

function canViewLocal(item) {
  return Boolean(item.is_local || item.local_status === "COMPLETED");
}

function needsSummaryCatchup(item) {
  if (!canViewLocal(item)) return false;
  const status = normalizeSummaryStatus(item.summary_status);
  return status !== "READY" && status !== "GENERATING" && status !== "QUEUED";
}

function missingSummaryLocals() {
  return state.allItems.filter((item) => needsSummaryCatchup(item));
}

/** 本地导入的 token 以 imp 开头，其余按飞书妙记。 */
function isLocalSource(item) {
  return String(item?.minute_token || "").startsWith("imp");
}

function sourceBadge(item) {
  if (isLocalSource(item)) {
    return `<span class="badge badge-source badge-source-local" title="本地来源">本地</span>`;
  }
  return `<span class="badge badge-source badge-source-feishu" title="飞书来源">飞书</span>`;
}

function localBadge(item) {
  if (item.is_local || item.local_status === "COMPLETED") {
    return `<span class="badge badge-local">已同步</span>`;
  }
  if (item.local_status === "DOWNLOADING") {
    return `<span class="badge badge-pending">同步中</span>`;
  }
  if (item.local_status === "FAILED") {
    return `<span class="badge badge-failed">同步失败</span>`;
  }
  return `<span class="badge">未同步</span>`;
}

const STATUS_FILTER_OPTIONS = [
  { value: "UNSYNCED", label: "未同步" },
  { value: "SYNCING", label: "同步中" },
  { value: "SYNCED", label: "已同步" },
  { value: "NO_SUMMARY", label: "未生成纪要" },
  { value: "SUMMARY_GENERATING", label: "生成纪要中" },
  { value: "HAS_SUMMARY", label: "有纪要" },
];

/** @type {Map<string, {selected: Set<string>, options: {value:string,label:string}[], onChange: Function}>} */
const multiSelectState = new Map();

function selectedStatusFilters() {
  return getMultiSelectValues("status-filter");
}

function selectedSpeakerFilters() {
  return getMultiSelectValues("speaker-filter");
}

function selectedOwnerFilters() {
  return [...document.querySelectorAll("#owner-filter-tags .filter-tag.is-active")]
    .map((el) => el.dataset.ownerId)
    .filter(Boolean);
}

function getMultiSelectValues(id) {
  const st = multiSelectState.get(id);
  return st ? [...st.selected] : [];
}

function renderMultiSelect(id) {
  const root = document.getElementById(id);
  const st = multiSelectState.get(id);
  if (!root || !st) return;
  const placeholder = root.dataset.placeholder || "请选择…";
  const selectedLabels = st.options
    .filter((opt) => st.selected.has(opt.value))
    .map((opt) => opt.label);
  const triggerText = selectedLabels.length
    ? `已选 ${selectedLabels.length} 项`
    : placeholder;
  const optionsHtml = st.options.length
    ? st.options
        .map(
          (opt) => `<label class="multi-select-option">
            <input type="checkbox" value="${escapeHtml(opt.value)}"${
              st.selected.has(opt.value) ? " checked" : ""
            } />
            <span>${escapeHtml(opt.label)}</span>
          </label>`
        )
        .join("")
    : `<div class="multi-select-empty">暂无可选项</div>`;
  const chipsHtml = selectedLabels.length
    ? st.options
        .filter((opt) => st.selected.has(opt.value))
        .map(
          (opt) => `<button type="button" class="multi-select-chip" data-value="${escapeHtml(
            opt.value
          )}">${escapeHtml(opt.label)}<i class="ri ri-close-line" aria-hidden="true"></i></button>`
        )
        .join("")
    : "";
  const open = root.classList.contains("is-open");
  root.innerHTML = `
    <button type="button" class="multi-select-trigger" aria-expanded="${open ? "true" : "false"}">
      <span>${escapeHtml(triggerText)}</span>
      <i class="ri ri-arrow-down-s-line" aria-hidden="true"></i>
    </button>
    <div class="multi-select-panel${open ? "" : " hidden"}">${optionsHtml}</div>
    <div class="multi-select-chips">${chipsHtml}</div>
  `;
}

function bindMultiSelect(id, { options, onChange }) {
  const root = document.getElementById(id);
  if (!root) return;
  const prev = multiSelectState.get(id);
  const selected = new Set(prev ? prev.selected : []);
  const valid = new Set(options.map((o) => o.value));
  for (const value of [...selected]) {
    if (!valid.has(value)) selected.delete(value);
  }
  multiSelectState.set(id, { selected, options, onChange });
  if (!root.dataset.boundMultiSelect) {
    root.dataset.boundMultiSelect = "1";
    root.addEventListener("click", (e) => {
      const st = multiSelectState.get(id);
      if (!st) return;
      const trigger = e.target.closest(".multi-select-trigger");
      if (trigger && root.contains(trigger)) {
        // 阻止冒泡：innerHTML 重绘后原 target 已脱离 DOM，
        // 文档级监听会误判为「点在外面」并立刻关掉面板
        e.stopPropagation();
        root.classList.toggle("is-open");
        renderMultiSelect(id);
        return;
      }
      const chip = e.target.closest(".multi-select-chip");
      if (chip && root.contains(chip)) {
        e.stopPropagation();
        st.selected.delete(chip.dataset.value || "");
        renderMultiSelect(id);
        st.onChange();
        return;
      }
      if (e.target.closest(".multi-select-panel") && root.contains(e.target)) {
        e.stopPropagation();
      }
    });
    root.addEventListener("change", (e) => {
      const st = multiSelectState.get(id);
      const input = e.target;
      if (!st || !(input instanceof HTMLInputElement) || input.type !== "checkbox") return;
      if (!root.contains(input)) return;
      e.stopPropagation();
      if (input.checked) st.selected.add(input.value);
      else st.selected.delete(input.value);
      renderMultiSelect(id);
      st.onChange();
    });
    document.addEventListener("click", (e) => {
      if (!root.classList.contains("is-open")) return;
      const target = e.target;
      // 重绘后旧节点已脱离 DOM，不能当「点在外面」处理
      if (target instanceof Node && (!target.isConnected || root.contains(target))) return;
      root.classList.remove("is-open");
      renderMultiSelect(id);
    });
  }
  renderMultiSelect(id);
}

function syncSpeakerFilterOptions() {
  const names = new Set();
  for (const item of state.allItems) {
    for (const name of item.speakers || []) {
      const n = String(name || "").trim();
      if (n) names.add(n);
    }
  }
  const options = [...names]
    .sort((a, b) => a.localeCompare(b, "zh"))
    .map((name) => ({ value: name, label: name }));
  bindMultiSelect("speaker-filter", {
    options,
    onChange: () => applyLocalView({ resetPage: true }),
  });
}

function itemMatchesOneStatus(item, filter) {
  const local = item.local_status || "NONE";
  const synced = Boolean(item.is_local || local === "COMPLETED");
  const summary = normalizeSummaryStatus(item.summary_status);
  switch (filter) {
    case "UNSYNCED":
      return !synced && local !== "DOWNLOADING";
    case "SYNCING":
      return local === "DOWNLOADING";
    case "SYNCED":
      return synced;
    case "NO_SUMMARY":
      return synced && summary !== "READY" && summary !== "GENERATING" && summary !== "QUEUED";
    case "SUMMARY_GENERATING":
      return summary === "GENERATING" || summary === "QUEUED";
    case "HAS_SUMMARY":
      return summary === "READY";
    default:
      return true;
  }
}

function matchesStatusFilters(item, filters) {
  if (!filters.length) return true;
  return filters.some((filter) => itemMatchesOneStatus(item, filter));
}

function matchesOwnerFilters(item, ownerIds) {
  if (!ownerIds.length) return true;
  return ownerIds.includes(String(item.owner_id || ""));
}

function matchesSpeakerFilters(item, speakers) {
  if (!speakers.length) return true;
  const present = new Set((item.speakers || []).map((n) => String(n)));
  return speakers.some((name) => present.has(name));
}

function bindFilterTagClicks(container, onChange) {
  if (!container || container.dataset.boundFilterTags) return;
  container.dataset.boundFilterTags = "1";
  container.addEventListener("click", (e) => {
    const tag = e.target.closest(".filter-tag");
    if (!tag || !container.contains(tag)) return;
    tag.classList.toggle("is-active");
    onChange();
  });
}

/** 超管用户表：整页生命周期只请求一次 /admin/users */
let adminUsersCache = null;
let adminUsersPromise = null;

async function ensureAdminUsers() {
  if (adminUsersCache) return adminUsersCache;
  if (adminUsersPromise) return adminUsersPromise;
  adminUsersPromise = (async () => {
    const owners = new Map();
    try {
      const res = await apiFetch("/admin/users");
      if (res.ok) {
        const data = await res.json();
      for (const user of data.items || []) {
        if (user?.id == null) continue;
        owners.set(
          String(user.id),
          user.display_name || user.username || `用户 ${user.id}`
        );
      }
      }
    } catch {
      /* 回退到列表内已有归属 */
    }
    adminUsersCache = owners;
    return owners;
  })().finally(() => {
    adminUsersPromise = null;
  });
  return adminUsersPromise;
}

async function loadOwnerFilterTags() {
  const field = $("#owner-filter-field");
  const box = $("#owner-filter-tags");
  if (!field || !box) return;
  if (!isSuperAdminView()) {
    field.classList.add("hidden");
    box.innerHTML = "";
    return;
  }
  field.classList.remove("hidden");
  const prev = new Set(selectedOwnerFilters());
  const owners = new Map(await ensureAdminUsers());
  for (const item of state.allItems) {
    if (item.owner_id == null || item.owner_id === "") continue;
    const id = String(item.owner_id);
    if (!owners.has(id)) {
      owners.set(id, item.owner_name || `用户 ${id}`);
    }
  }

  const entries = [...owners.entries()].sort((a, b) =>
    String(a[1]).localeCompare(String(b[1]), "zh")
  );
  if (!entries.length) {
    box.innerHTML = `<span class="meeting-meta">暂无管理员</span>`;
    return;
  }
  box.innerHTML = entries
    .map(
      ([id, name]) =>
        `<button type="button" class="filter-tag${prev.has(id) ? " is-active" : ""}" data-owner-id="${escapeHtml(id)}">${escapeHtml(name)}</button>`
    )
    .join("");
}

function syncOwnerFilterOptions() {
  return loadOwnerFilterTags();
}

function normalizeSummaryStatus(status) {
  // 后端 broker 用 COMPLETED，列表落盘状态用 READY；统一成前端识别的值
  if (status === "COMPLETED") return "READY";
  return status || "NONE";
}

function summaryBadge(item) {
  switch (normalizeSummaryStatus(item.summary_status)) {
    case "READY":
      return `<span class="badge badge-summary">有纪要</span>`;
    case "GENERATING":
    case "QUEUED":
      return `<span class="badge badge-pending">生成纪要中</span>`;
    case "FAILED":
      return `<span class="badge badge-failed">纪要失败</span>`;
    default:
      return "";
  }
}

async function refreshSummaryBadges() {
  // 只问进行中的纪要进度，绝不再打飞书 list
  const inflight = state.allItems.filter((item) => {
    const status = normalizeSummaryStatus(item.summary_status);
    return status === "GENERATING" || status === "QUEUED";
  });
  if (!inflight.length) return;

  try {
    const res = await apiFetch("/meetings/summary/progress/batch", {
      method: "POST",
      body: JSON.stringify({
        items: inflight.map((item) => ({
          minute_token: item.minute_token,
          owner_user_id: ownerUserIdFromItem(item),
        })),
      }),
    });
    if (!res.ok) return;
    const data = await res.json();
    const byKey = new Map(
      (data.items || []).map((row) => [
        progressItemKey(row.minute_token, row.owner_user_id),
        row,
      ])
    );
    let changed = false;
    for (const item of inflight) {
      const row = byKey.get(progressItemKey(item.minute_token, ownerUserIdFromItem(item)));
      if (!row) continue;
      const next = normalizeSummaryStatus(row.status || item.summary_status);
      if (next !== normalizeSummaryStatus(item.summary_status)) {
        item.summary_status = next;
        changed = true;
      }
      if (next === "READY" || next === "FAILED") {
        clearItemProgress(item.minute_token, ownerUserIdFromItem(item));
        continue;
      }
      const total = Number(row.llm_slots_total);
      const free = Number(row.llm_slots_free);
      const poolHint =
        Number.isFinite(total) && total > 0
          ? `大模型空闲 ${Number.isFinite(free) ? Math.max(0, free) : 0}/${total}`
          : "";
      const modeLabel = row.progress_profile && row.progress_profile.label;
      const stageBase = row.stage || (next === "QUEUED" ? "排队中" : "生成纪要中");
      const labeled = modeLabel ? `${modeLabel} · ${stageBase}` : stageBase;
      setItemProgress(
        item.minute_token,
        {
          percent: row.percent,
          stage: poolHint ? `${labeled} · ${poolHint}` : labeled,
          status: next === "QUEUED" ? "pending" : "downloading",
        },
        ownerUserIdFromItem(item)
      );
    }
    if (changed) {
      saveListCache(state.allItems);
      applyLocalView();
    }
  } catch {
    /* ignore */
  }
}

function buildCloudSyncParams(pageToken) {
  // 进页/刷新只带时间窗拉全量；关键词、时长、排序、翻页都在本地做
  const params = new URLSearchParams({
    page_size: String(CLOUD_PAGE_SIZE),
    sort_order: "desc",
  });
  const start = $("#start-time").value;
  const end = $("#end-time").value;
  if (start) params.set("start_time", start);
  if (end) params.set("end_time", end);
  if (pageToken) params.set("page_token", pageToken);
  return params;
}

function parseMeetingTime(value) {
  return typeof parseTimeMs === "function" ? parseTimeMs(value) : null;
}

function filterAndSortAllItems() {
  const keyword = $("#search-input").value.trim().toLowerCase();
  const startRaw = $("#start-time").value;
  const endRaw = $("#end-time").value;
  const start = startRaw ? Date.parse(startRaw) : null;
  const end = endRaw ? Date.parse(endRaw) : null;
  const minDur = $("#min-duration").value.trim();
  const maxDur = $("#max-duration").value.trim();
  const minMs = minDur === "" ? null : Number(minDur) * 60_000;
  const maxMs = maxDur === "" ? null : Number(maxDur) * 60_000;
  const statusFilters = selectedStatusFilters();
  const speakerFilters = selectedSpeakerFilters();
  const ownerFilters = selectedOwnerFilters();
  const sourceFilter = $("#source-filter")?.value || "";

  let rows = state.allItems.filter((item) => {
    if (sourceFilter === "local" && !isLocalSource(item)) return false;
    if (sourceFilter === "feishu" && isLocalSource(item)) return false;
    if (keyword) {
      const hay = [
        item.title,
        item.display_info,
        item.keywords,
        item.owner_name,
        item.owner_id,
        item.minute_token,
        item.description,
        ...(item.speakers || []),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(keyword)) return false;
    }
    if (!matchesStatusFilters(item, statusFilters)) return false;
    if (!matchesSpeakerFilters(item, speakerFilters)) return false;
    if (!matchesOwnerFilters(item, ownerFilters)) return false;
    const created = parseMeetingTime(item.create_time);
    if (start != null && !Number.isNaN(start) && created != null && created < start) return false;
    if (end != null && !Number.isNaN(end) && created != null && created > end) return false;
    if (minMs != null && !Number.isNaN(minMs) && (item.duration_ms == null || item.duration_ms < minMs)) {
      return false;
    }
    if (maxMs != null && !Number.isNaN(maxMs) && (item.duration_ms == null || item.duration_ms > maxMs)) {
      return false;
    }
    return true;
  });

  rows.sort((a, b) => {
    const ka = parseMeetingTime(a.create_time) || 0;
    const kb = parseMeetingTime(b.create_time) || 0;
    return state.sortOrder === "asc" ? ka - kb : kb - ka;
  });
  return rows;
}

function applyLocalView({ resetPage = false } = {}) {
  if (resetPage) state.pageIndex = 0;
  const filtered = filterAndSortAllItems();
  state.filteredTotal = filtered.length;
  const pageCount = Math.max(1, Math.ceil(filtered.length / state.pageSize) || 1);
  if (state.pageIndex >= pageCount) state.pageIndex = pageCount - 1;
  if (state.pageIndex < 0) state.pageIndex = 0;
  const start = state.pageIndex * state.pageSize;
  state.items = filtered.slice(start, start + state.pageSize);
  renderList();
  updateDownloadBtn();
  updatePager(pageCount);
  const sortLabel = state.sortOrder === "asc" ? "正序（旧→新）" : "倒序（新→旧）";
  const syncHint = state.syncing
    ? isSuperAdminView()
      ? " · 正在加载全站…"
      : " · 正在同步云端…"
    : state.lastSyncedAt
      ? isSuperAdminView()
        ? ` · 全站 ${describeCacheAge(state.lastSyncedAt)}`
        : ` · 云端 ${describeCacheAge(state.lastSyncedAt)}`
      : "";
  setStatus(
    `共 ${filtered.length} 条 · 第 ${filtered.length ? state.pageIndex + 1 : 0}/${filtered.length ? pageCount : 0} 页 · ${sortLabel}${syncHint}`
  );
}

function updatePager(pageCount) {
  $("#prev-page").disabled = state.pageIndex <= 0;
  $("#next-page").disabled = state.pageIndex + 1 >= pageCount || state.filteredTotal === 0;
  const indicator = $("#page-indicator");
  if (indicator) {
    indicator.textContent =
      state.filteredTotal === 0
        ? "0 / 0"
        : `${state.pageIndex + 1} / ${pageCount}`;
  }
}

function renderList() {
  const list = $("#meeting-list");
  list.innerHTML = "";

  if (!state.items.length) {
    list.innerHTML = `<li class="meeting-item"><span class="meeting-meta">暂无数据</span></li>`;
    return;
  }

  state.items.forEach((item) => {
    const li = document.createElement("li");
    li.className = "meeting-item";
    li.dataset.token = item.minute_token;
    const ownerId = ownerUserIdFromItem(item);
    if (ownerId != null) li.dataset.owner = String(ownerId);
    const key = listItemKey(item);

    const canOpen = canViewLocal(item);
    const titleClass = canOpen ? "meeting-title clickable" : "meeting-title";
    const title = meetingTitle(item);
    const extra = meetingExtraLine(item);
    const link = meetingLink(item);
    const meta = meetingMetaParts(item).join(" · ");
    const ownerAttr =
      ownerId != null ? ` data-owner="${escapeHtml(String(ownerId))}"` : "";
    const viewBtn = canOpen
      ? `<button type="button" class="btn btn-sm btn-view" data-view="${item.minute_token}"${ownerAttr}>${btnContent("eye-line", "查看")}</button>`
      : "";
    const catchupBtn = needsSummaryCatchup(item)
      ? `<button type="button" class="btn btn-sm btn-catchup" data-catchup="${item.minute_token}"${ownerAttr}>${btnContent(
          "restart-line",
          normalizeSummaryStatus(item.summary_status) === "FAILED" ? "重试纪要" : "补跑纪要"
        )}</button>`
      : "";
    const deleteBtn = `<button type="button" class="btn btn-sm btn-delete" data-delete="${item.minute_token}"${ownerAttr}>${btnContent("delete-bin-line", "删除")}</button>`;
    const rowActions = `<div class="meeting-row-actions">${catchupBtn}${viewBtn}${deleteBtn}</div>`;

    li.innerHTML = `
      <input type="checkbox" data-key="${escapeHtml(key)}" data-token="${item.minute_token}" ${state.selected.has(key) ? "checked" : ""} />
      <div class="meeting-body">
        <div class="meeting-title-row">
          <div class="meeting-title-main">
            ${sourceBadge(item)}
            <p class="${titleClass}${canOpen ? " is-renamable" : ""}" data-token="${item.minute_token}" data-open="${canOpen}"${ownerAttr}><span class="meeting-title-text" ${canOpen ? 'title="双击改名，单击打开"' : ""}>${escapeHtml(title)}</span>${localBadge(item)}${summaryBadge(item)}</p>
          </div>
          ${rowActions}
        </div>
        <p class="meeting-meta">${escapeHtml(meta)}</p>
        ${extra ? `<p class="meeting-desc">${escapeHtml(extra)}</p>` : ""}
        ${link ? `<p class="meeting-link"><a href="${escapeHtml(link)}" target="_blank" rel="noopener">在飞书中打开</a></p>` : ""}
        ${itemProgressBlock(item)}
      </div>
    `;
    list.appendChild(li);
  });

  list.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener("change", () => {
      const key = cb.dataset.key;
      if (cb.checked) state.selected.add(key);
      else state.selected.delete(key);
      updateDownloadBtn();
    });
  });

  list.querySelectorAll(".meeting-title.clickable").forEach((el) => {
    let openTimer = 0;
    el.addEventListener("click", (e) => {
      if (e.target.closest("input") || el.dataset.renaming === "1") return;
      window.clearTimeout(openTimer);
      openTimer = window.setTimeout(() => {
        openMeeting(el.dataset.token, el.dataset.owner);
      }, 280);
    });
    const textEl = el.querySelector(".meeting-title-text");
    textEl?.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      window.clearTimeout(openTimer);
      const item = findItemByTokenOwner(el.dataset.token, el.dataset.owner);
      if (!item || !canViewLocal(item)) return;
      startInlineRename(textEl, {
        value: meetingTitle(item),
        onCommit: async (next) => {
          await renameMeetingTitle(item.minute_token, next, ownerUserIdFromItem(item));
          item.title = next;
          item.display_info = next;
          textEl.textContent = next;
          saveListCache(state.allItems);
          setStatus(`已改名为「${next}」`);
        },
      });
    });
  });

  list.querySelectorAll(".btn-view").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openMeeting(btn.dataset.view, btn.dataset.owner);
    });
  });

  list.querySelectorAll(".btn-catchup").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      catchupOneSummary(btn.dataset.catchup, btn.dataset.owner);
    });
  });

  list.querySelectorAll(".btn-delete").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      dismissMeeting(btn.dataset.delete, btn.dataset.owner);
    });
  });
}

async function dismissMeeting(token, ownerId) {
  const item = findItemByTokenOwner(token, ownerId);
  const title = item ? meetingTitle(item) : token;
  if (!window.confirm(`从列表删除「${title}」？删除后，刷新列表也不会再下载同步。`)) {
    return;
  }
  let url = `/meetings/${encodeURIComponent(token)}`;
  if (isSuperAdminView()) {
    const owner = ownerId != null && ownerId !== "" ? ownerId : ownerUserIdFromItem(item);
    if (owner == null || owner === "") {
      setStatus("缺少归属用户，无法删除");
      return;
    }
    url += `?owner_user_id=${encodeURIComponent(owner)}`;
  }
  try {
    const res = await apiFetch(url, { method: "DELETE" });
    if (!res.ok && res.status !== 204) {
      const err = await res.json().catch(() => ({}));
      throw new Error(typeof err.detail === "string" ? err.detail : "删除失败");
    }
    const key = item ? listItemKey(item) : String(token);
    state.allItems = state.allItems.filter((row) => listItemKey(row) !== key);
    state.selected.delete(key);
    saveListCache(state.allItems);
    applyLocalView();
    setStatus(`已从列表删除「${title}」`);
  } catch (e) {
    setStatus(`删除失败：${e.message || e}`);
  }
}

function selectedMeetingItems() {
  return state.allItems.filter((item) => state.selected.has(listItemKey(item)));
}

function selectedLocalItems() {
  return selectedMeetingItems().filter(canViewLocal);
}

function updateSelectAllBtnLabel() {
  const btn = $("#select-all-btn");
  if (!btn) return;
  const keys = state.items.map(listItemKey).filter(Boolean);
  const allSelected = keys.length > 0 && keys.every((key) => state.selected.has(key));
  if (allSelected) setBtnContent(btn, "close-circle-line", "取消全选");
  else setBtnContent(btn, "checkbox-multiple-line", "全选本页");
}

function updateDownloadBtn() {
  $("#download-btn").disabled = state.selected.size === 0;
  const locals = selectedLocalItems();
  // 纪要只能基于本地转写生成，没下载的选中项不算数
  $("#batch-summary-btn").disabled = locals.length === 0;
  const catchupBtn = $("#catchup-summary-btn");
  if (catchupBtn) catchupBtn.disabled = missingSummaryLocals().length === 0;
  const shareBtn = $("#share-selected-btn");
  if (shareBtn) shareBtn.disabled = locals.length === 0;
  const exportBtn = $("#export-selected-btn");
  if (exportBtn) exportBtn.disabled = locals.length === 0;
  updateSelectAllBtnLabel();
}

function setStatus(msg, { thinking = false } = {}) {
  const el = $("#list-status");
  if (!el) return;
  if (thinking) {
    setThinkingStatus(el);
    return;
  }
  el.textContent = msg;
}

function showListThinking() {
  const list = $("#meeting-list");
  if (!list) return;
  list.innerHTML = `<li class="meeting-item">${thinkingHtml({ block: true })}</li>`;
}

function hideScopeBanner() {
  $("#scope-banner").classList.add("hidden");
}

function showScopeError(result) {
  const banner = $("#scope-banner");
  const link = $("#scope-auth-link");
  const title = $("#scope-banner-title");
  const msg = $("#scope-banner-msg");

  if (result.needs_app_scope && result.scope_auth_url) {
    banner.classList.remove("hidden");
    link.href = result.scope_auth_url;
    setBtnContent(link, "external-link-line", "去飞书开通权限");
    link.removeAttribute("target");
    title.textContent = "下载失败：应用权限不足";
    msg.textContent = result.error_message || "请在飞书开发者后台为应用开通妙记相关权限并发布应用。";
    return true;
  }

  if (result.needs_user_login) {
    banner.classList.remove("hidden");
    link.href = authState.reauthUrl || `${API}/auth/feishu/login?reauth=1`;
    setBtnContent(link, "shield-keyhole-line", "重新授权");
    link.removeAttribute("target");
    title.textContent = "下载失败：用户授权不足";
    msg.textContent =
      result.error_message ||
      "当前登录未包含下载所需权限，请点击重新授权并在飞书授权页勾选全部妙记权限。";
    return true;
  }

  return false;
}

function showMissingScopeWarning(missingScopes) {
  if (!missingScopes?.length) {
    return;
  }
  const banner = $("#scope-banner");
  const link = $("#scope-auth-link");
  const title = $("#scope-banner-title");
  const msg = $("#scope-banner-msg");
  banner.classList.remove("hidden");
  link.href = authState.reauthUrl || `${API}/auth/feishu/login?reauth=1`;
  setBtnContent(link, "shield-keyhole-line", "重新授权");
  link.removeAttribute("target");
  title.textContent = "授权不完整，无法下载";
  msg.textContent = `缺少权限：${missingScopes.join("、")}。请重新授权；若仍失败，请在飞书开发者后台开通对应用户权限并发布应用。`;
}
