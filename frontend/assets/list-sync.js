/* 列表页：本地缓存与云端 / 入库同步。 */

function saveListCache(items) {
  try {
    localStorage.setItem(
      listCacheKey(),
      JSON.stringify({ saved_at: Date.now(), items })
    );
  } catch {
    /* 无痕模式或配额已满：缓存只是加速手段，写不进去不影响正常加载 */
  }
}

function loadListCache() {
  let cached;
  try {
    cached = JSON.parse(localStorage.getItem(listCacheKey()) || "null");
  } catch {
    localStorage.removeItem(listCacheKey());
    return null;
  }
  if (!cached?.items?.length) return null;
  return cached;
}

function describeCacheAge(savedAt) {
  const minutes = Math.round((Date.now() - savedAt) / 60000);
  if (minutes < 1) return "刚刚同步";
  if (minutes < 60) return `${minutes} 分钟前同步`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} 小时前同步` : `${Math.round(hours / 24)} 天前同步`;
}

function mergeByMinuteToken(freshItems, previousItems) {
  // 超管按 owner+token，普通用户仍按 token：云端条目为准，进行中的纪要状态先留着
  const prev = new Map(previousItems.map((item) => [listItemKey(item), item]));
  return freshItems.map((item) => {
    const old = prev.get(listItemKey(item));
    if (!old) return item;
    const keepInFlight =
      (old.summary_status === "QUEUED" || old.summary_status === "GENERATING") &&
      (!item.summary_status || item.summary_status === "NONE");
    return keepInFlight ? { ...item, summary_status: old.summary_status } : item;
  });
}

/** 翻页同步中：已拉到的云端页覆盖同键，其余缓存项先保留，避免列表先缩后涨 */
function mergeCloudProgress(partialFresh, baseline) {
  const seen = new Set(partialFresh.map((item) => listItemKey(item)));
  const merged = mergeByMinuteToken(partialFresh, baseline);
  const pending = baseline.filter((item) => item?.minute_token && !seen.has(listItemKey(item)));
  return pending.length ? merged.concat(pending) : merged;
}

function showCachedListFirst() {
  const cached = loadListCache();
  if (!cached) return;
  state.allItems = cached.items;
  state.lastSyncedAt = cached.saved_at || null;
  syncOwnerFilterOptions();
  syncSpeakerFilterOptions();
  applyLocalView({ resetPage: true });
  setStatus("Thinking...", { thinking: true });
}

async function fetchCloudPage(pageToken) {
  const res = await apiFetch(`/meetings/cloud?${buildCloudSyncParams(pageToken)}`);
  if (res.status === 401) {
    const err = await res.json().catch(() => ({}));
    const detail = err.detail || {};
    // 管理端已通过；这里的 401 来自飞书用户授权缺失
    const loginUrl = detail.login_url || "/api/v1/auth/feishu/login";
    $("#auth-banner").classList.remove("hidden");
    $("#login-link").href = loginUrl;
    throw new Error(detail.message || "请先登录飞书账号");
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(typeof err.detail === "string" ? err.detail : res.statusText);
  }
  return res.json();
}

async function fetchStoredList() {
  const res = await apiFetch("/meetings/stored?limit=2000");
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const detail =
      typeof err.detail === "string"
        ? err.detail
        : res.status === 404
          ? "全站列表接口不存在，请重启后端后再试"
          : res.statusText || "加载失败";
    throw new Error(detail);
  }
  return res.json();
}

async function refreshFromCloud() {
  if (state.syncing) return;
  state.syncing = true;
  if (!state.allItems.length) {
    showListThinking();
    setStatus("Thinking...", { thinking: true });
  } else {
    applyLocalView();
    setStatus("Thinking...", { thinking: true });
  }
  try {
    let collected;
    const previousBaseline = state.allItems;
    if (isSuperAdminView()) {
      // 超管：全站列表与用户表并行（用户表整页只打一次）
      const [data] = await Promise.all([fetchStoredList(), ensureAdminUsers()]);
      collected = data.items || [];
    } else {
      // 普通用户：page_token 必须串行；每页回来就渐进渲染，缩短首屏空白
      const byToken = new Map();
      // 本地导入的会议只在入库列表里，云端列表看不见它们，得并一份进来
      const storedP = fetchStoredList().catch(() => ({ items: [] }));
      let pageToken = null;
      let guard = 0;
      let firstPaint = true;
      do {
        const data = await fetchCloudPage(pageToken);
        const batch = data.items || [];
        let added = 0;
        for (const item of batch) {
          const key = listItemKey(item);
          if (!item?.minute_token || !key || byToken.has(key)) continue;
          byToken.set(key, item);
          added += 1;
        }
        // 飞书偶发 has_more=true 却不再给出新会议时立刻停，避免空转
        pageToken = data.has_more && added > 0 ? data.page_token : null;
        guard += 1;
        const partial = [...byToken.values()];
        state.allItems = mergeCloudProgress(partial, previousBaseline);
        state.lastSyncedAt = Date.now();
        syncSpeakerFilterOptions();
        applyLocalView(firstPaint ? { resetPage: true } : undefined);
        firstPaint = false;
        setStatus(
          pageToken
            ? `Thinking... · 已同步 ${byToken.size}`
            : "Thinking...",
          { thinking: true }
        );
      } while (pageToken && guard < 200);
      for (const item of (await storedP).items || []) {
        const key = listItemKey(item);
        if (item?.minute_token && key && !byToken.has(key)) {
          byToken.set(key, item);
        }
      }
      collected = [...byToken.values()];
    }

    state.allItems = mergeByMinuteToken(collected, previousBaseline);
    state.lastSyncedAt = Date.now();
    saveListCache(state.allItems);
    syncOwnerFilterOptions();
    syncSpeakerFilterOptions();
    applyLocalView({ resetPage: true });
  } catch (e) {
    if (state.allItems.length) {
      applyLocalView();
      setStatus(
        isSuperAdminView()
          ? `全站列表加载失败：${e.message}（下方仍是缓存）`
          : `云端同步失败：${e.message}（下方仍是本地数据）`
      );
      return;
    }
    setStatus(`加载失败：${e.message}`);
    state.items = [];
    renderList();
    updatePager(1);
  } finally {
    state.syncing = false;
    if (state.allItems.length) applyLocalView();
  }
}

/* —— 本地导入 —— */

// 小文件走服务器直传更省一次往返；大文件必须直传 R2，否则隧道扛不住
const IMPORT_DIRECT_LIMIT = 8 * 1024 * 1024;
