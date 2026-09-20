/* 详情页：共享状态与时间戳。 */

if (!requireAdminPage()) throw new Error("redirecting to login");

const detailState = {
  fullTranscriptText: "",
  segments: [],
  mediaElement: null,
  mediaHandlers: null,
  activeSegmentIndex: -1,
  token: "",
  ownerUserId: "",
  summaryMarkdown: "",
  summaryStream: null,
  streamOpenSeq: 0,
  streamBuffer: "",
  streamRenderScheduled: false,
  summaryStatus: "",
  lastStatus: null,
  stageStartedAt: 0,
  progressTicker: null,
  transcribeTimer: null,
  planCount: 0,
  activeTab: "summary",
  scrollMode: localStorage.getItem("minutes_scroll_mode") === "free" ? "free" : "follow",
};

/** 超管访问他人资源时附带 owner_user_id；普通用户由 JWT 决定，无需传。 */
function withOwnerQuery(url) {
  const owner = detailState.ownerUserId;
  if (!owner) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}owner_user_id=${encodeURIComponent(owner)}`;
}

const SPEAKER_LINE_RE = /^(.+?)\s+(\d{1,2}:\d{2}:\d{2}(?:\.\d{1,3})?)\s*$/;
const TIME_ANCHOR_RE = /^\d{1,2}:\d{2}:\d{2}$/;

function parseTimestamp(value) {
  const parts = value.trim().split(":");
  if (parts.length === 3) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  }
  if (parts.length === 2) {
    return Number(parts[0]) * 60 + Number(parts[1]);
  }
  return 0;
}

function formatTimestamp(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00:00";
  const totalMs = Math.floor(seconds * 1000);
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  if (h > 0) {
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  if (ms > 0) {
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
