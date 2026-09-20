/* 列表页：本地导入（R2 直传或走服务器）。 */

function setImportProgress(percent, label) {
  const box = $("#import-progress");
  if (!box) return;
  box.classList.remove("hidden");
  $("#import-progress-fill").style.width = `${Math.max(0, Math.min(100, percent))}%`;
  $("#import-progress-label").textContent = label;
}

function closeImportDialog() {
  $("#import-dialog")?.classList.add("hidden");
}

function openImportDialog() {
  const dialog = $("#import-dialog");
  if (!dialog) return;
  $("#import-file").value = "";
  $("#import-title-input").value = "";
  $("#import-progress")?.classList.add("hidden");
  $("#import-progress-label").textContent = "";
  $("#import-confirm").disabled = false;
  dialog.classList.remove("hidden");
}

/** fetch 没有上传进度事件，几百兆的文件必须靠 XHR 才能给出进度条。 */
function putWithProgress(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let sentBytes = 0;
    const fail = (message) => {
      const error = new Error(message);
      // 让调用方能区分「预检就被拦下」和「传了一半断了」
      error.sentBytes = sentBytes;
      reject(error);
    };
    xhr.open("PUT", url, true);
    xhr.upload.addEventListener("progress", (e) => {
      sentBytes = e.loaded;
      if (e.lengthComputable) onProgress((e.loaded / e.total) * 100);
    });
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : fail(`上传失败 HTTP ${xhr.status}`);
    xhr.onerror = () =>
      fail(
        sentBytes
          ? "直传中断，请检查网络或本机代理后重试"
          : "直传被拦：R2 桶可能没放开本站 PUT 跨域，或本机代理拦截了对象存储。请关掉系统代理后重试"
      );
    xhr.send(file);
  });
}

/** 拿直传签名；R2 没开或签不出来时返回 null，让调用方退回服务器直传。 */
async function requestImportPresign(file) {
  setImportProgress(2, "申请上传地址…");
  try {
    const res = await apiFetch("/imports/presign", {
      method: "POST",
      body: JSON.stringify({ filename: file.name, size: file.size }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.upload_url) return null;
    return data;
  } catch {
    return null;
  }
}

async function importViaR2(file, title, signed) {
  await putWithProgress(signed.upload_url, file, (percent) => {
    setImportProgress(2 + percent * 0.78, `上传中 ${percent.toFixed(0)}%`);
  });
  // 文件已经在 R2 上了，后面 commit 再失败也不能改走隧道直传
  setImportProgress(85, "服务器正在收取文件…");
  try {
    const commit = await apiFetch("/imports/commit", {
      method: "POST",
      body: JSON.stringify({
        minute_token: signed.minute_token,
        object_key: signed.object_key,
        filename: file.name,
        title: title || null,
      }),
    });
    const data = await commit.json().catch(() => ({}));
    if (!commit.ok) {
      throw new Error(
        typeof data.detail === "string" ? data.detail : commit.statusText
      );
    }
    return data;
  } catch (e) {
    if (e) e.r2PutDone = true;
    throw e;
  }
}

async function importViaServer(file, title) {
  const form = new FormData();
  form.append("file", file);
  if (title) form.append("title", title);
  setImportProgress(10, "上传中…");
  // 不走 apiFetch：它会给 body 补 application/json，而 multipart 必须让浏览器
  // 自己写 Content-Type 才带得上 boundary
  const headers = {};
  const bearer = getActiveBearer();
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  let res = await fetch(`${API}/imports/upload`, {
    method: "POST",
    headers,
    body: form,
  });
  if (res.status === 401) {
    const refreshed = await scheduleSessionRefresh();
    if (refreshed && getActiveBearer()) {
      const retryHeaders = {};
      retryHeaders.Authorization = `Bearer ${getActiveBearer()}`;
      res = await fetch(`${API}/imports/upload`, {
        method: "POST",
        headers: retryHeaders,
        body: form,
      });
    }
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 502 || res.status === 504) {
      throw new Error(
        "服务器入口超时。大文件请走对象存储直传，不要从公网域名经隧道上传"
      );
    }
    throw new Error(typeof data.detail === "string" ? data.detail : res.statusText);
  }
  return data;
}

async function confirmImport() {
  const file = $("#import-file")?.files?.[0];
  if (!file) {
    setImportProgress(0, "请先选择文件");
    return;
  }
  const title = $("#import-title-input")?.value.trim() || "";
  $("#import-confirm").disabled = true;
  try {
    // 超过 8MB 必须直传 R2。预检失败再改走隧道，公网入口会直接 502
    const needsDirect = file.size > IMPORT_DIRECT_LIMIT;
    const signed = needsDirect ? await requestImportPresign(file) : null;
    let data = null;
    if (needsDirect && !signed) {
      throw new Error(
        "大文件需要直传到对象存储，当前拿不到上传地址。请确认已启用 R2，或把文件放到服务器本地再导入"
      );
    }
    if (signed) {
      data = await importViaR2(file, title, signed);
    } else {
      data = await importViaServer(file, title);
    }
    setImportProgress(100, data.message || "已导入");
    setStatus(`已导入「${data.title}」，${data.message || ""}`);
    closeImportDialog();
    await refreshFromCloud();
    openMeeting(data.minute_token, data.owner_user_id);
  } catch (e) {
    setImportProgress(0, `导入失败：${e.message || e}`);
    $("#import-confirm").disabled = false;
  }
}
