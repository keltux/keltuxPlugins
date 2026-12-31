"use strict";

/**
 * 用量罗盘 · Token Compass · 插件运行时
 *
 * 职责：
 *  - 监听 agent.request.finished，把每次模型调用的 token 记到 data://compass.json
 *    （按会话、按天、按模型分桶），花费在展示时用「单价表」现算，改单价后历史立刻重算；
 *  - 聊天输入框上方的面板（contributes.dashboards）与工具栏弹层（chat.input.toolbar）
 *    共用同一套卡片：本会话花费、上下文压力、缓存命中、今日累计与预算进度；
 *  - 卡片内可直接改预算与单价（submit 回调），也可从配置页改；
 *  - 给 AI 三个工具：读报表、设预算、模型比价；
 *  - 达到/超出预算时用 host.notify 提醒（每天 / 每会话各一次）。
 */

const readline = require("node:readline");

const STORE_PATH = "data://compass.json";
const STORE_VERSION = 1;
const MAX_DAYS = 30;
const MAX_SESSIONS = 80;
const MAX_MODELS_PER_BUCKET = 12;
const MAX_PRICE_ENTRIES = 48;
const MAX_MODEL_NAME = 120;
const MAX_TITLE = 80;
const MAX_SESSION_LOOKUPS = 200;

/* ------------------------------------------------------------------ *
 * JSON-RPC 基础设施
 * ------------------------------------------------------------------ */

let sequence = 0;
const pending = new Map();

function log(message) {
  try {
    process.stderr.write("[token-compass] " + message + "\n");
  } catch (_) {
    /* ignore */
  }
}

function write(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function emit(name, payload) {
  try {
    write({ jsonrpc: "2.0", method: "plugin.event", params: { name: name, payload: payload || {} } });
  } catch (_) {
    /* ignore */
  }
}

function hostCall(method, params) {
  const id = "h" + ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.delete(id)) reject(new Error("TIMEOUT: " + method));
    }, 30000);
    if (typeof timer.unref === "function") timer.unref();
    pending.set(id, { resolve: resolve, reject: reject, timer: timer });
    write({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
  });
}

function settle(message) {
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error) {
    const error = new Error(message.error.message || message.error.code || "宿主调用失败");
    error.code = message.error.code;
    entry.reject(error);
    return;
  }
  entry.resolve(message.result);
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback === undefined ? 0 : fallback;
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function fmtInt(value) {
  const n = Math.round(num(value, 0));
  return n.toLocaleString("en-US");
}

function fmtCompact(value) {
  const n = Math.round(num(value, 0));
  if (n >= 1000000) return (n / 1000000).toFixed(2).replace(/0+$/, "").replace(/\.$/, "") + "M";
  if (n >= 10000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return fmtInt(n);
}

function fmtCost(value) {
  const v = num(value, 0);
  if (v <= 0) return "$0";
  if (v < 0.0001) return "<$0.0001";
  if (v < 1) return "$" + v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  if (v < 100) return "$" + v.toFixed(2);
  return "$" + Math.round(v).toLocaleString("en-US");
}

function fmtPercent(value) {
  const v = num(value, 0);
  if (v <= 0) return "0%";
  if (v < 1) return v.toFixed(1) + "%";
  return Math.round(v) + "%";
}

function dayKey(timestamp) {
  const date = timestamp ? new Date(timestamp) : new Date();
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return y + "-" + m + "-" + d;
}

/* ------------------------------------------------------------------ *
 * 存储
 * ------------------------------------------------------------------ */

let cache = null;
let loadPromise = null;
let saveTimer = null;
let writeChain = Promise.resolve();

function blankSettings() {
  return { dailyBudget: 0, sessionBudget: 0, warnRatio: 0.8, notify: true, prices: {} };
}

function blankStore() {
  return {
    version: STORE_VERSION,
    settings: blankSettings(),
    sessionModels: {},
    sessions: {},
    days: {},
    notifyState: { dayDate: "", dayLevel: 0, sessions: {} }
  };
}

function cleanModel(value) {
  return String(value == null ? "" : value).trim().slice(0, MAX_MODEL_NAME);
}

function readBucket(raw) {
  const bucket = { models: {} };
  if (!raw || typeof raw !== "object") return bucket;
  const source = raw.models && typeof raw.models === "object" ? raw.models : {};
  let count = 0;
  for (const key of Object.keys(source)) {
    const item = source[key];
    if (!item || typeof item !== "object") continue;
    if (count >= MAX_MODELS_PER_BUCKET) break;
    const name = cleanModel(key) || "unknown";
    bucket.models[name] = {
      input: Math.max(0, Math.round(num(item.input, 0))),
      output: Math.max(0, Math.round(num(item.output, 0))),
      cached: Math.max(0, Math.round(num(item.cached, 0))),
      requests: Math.max(0, Math.round(num(item.requests, 0)))
    };
    count += 1;
  }
  return bucket;
}

function readSettings(raw) {
  const settings = blankSettings();
  if (!raw || typeof raw !== "object") return settings;
  settings.dailyBudget = clamp(num(raw.dailyBudget, 0), 0, 100000);
  settings.sessionBudget = clamp(num(raw.sessionBudget, 0), 0, 100000);
  settings.warnRatio = clamp(num(raw.warnRatio, 0.8), 0.1, 1);
  settings.notify = raw.notify === undefined ? true : !!raw.notify;
  const prices = raw.prices && typeof raw.prices === "object" ? raw.prices : {};
  let count = 0;
  for (const key of Object.keys(prices)) {
    if (count >= MAX_PRICE_ENTRIES) break;
    const model = cleanModel(key);
    if (!model) continue;
    const item = prices[key];
    if (!item || typeof item !== "object") continue;
    const input = clamp(num(item.input, 0), 0, 100000);
    const output = clamp(num(item.output, 0), 0, 100000);
    if (input <= 0 && output <= 0) continue;
    const entry = { input: input, output: output };
    if (item.cache !== undefined && item.cache !== null && item.cache !== "") {
      entry.cache = clamp(num(item.cache, 0), 0, 100000);
    }
    settings.prices[model] = entry;
    count += 1;
  }
  return settings;
}

function normalizeStore(raw) {
  const store = blankStore();
  if (!raw || typeof raw !== "object") return store;
  store.settings = readSettings(raw.settings);

  if (raw.sessionModels && typeof raw.sessionModels === "object") {
    for (const key of Object.keys(raw.sessionModels)) {
      const model = cleanModel(raw.sessionModels[key]);
      if (model) store.sessionModels[key] = model;
    }
  }

  if (raw.sessions && typeof raw.sessions === "object") {
    for (const key of Object.keys(raw.sessions)) {
      const item = raw.sessions[key];
      if (!item || typeof item !== "object") continue;
      const bucket = readBucket(item.bucket);
      store.sessions[key] = {
        title: String(item.title || "").slice(0, MAX_TITLE),
        updatedAt: num(item.updatedAt, 0),
        bucket: bucket
      };
    }
  }

  if (raw.days && typeof raw.days === "object") {
    for (const key of Object.keys(raw.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue;
      store.days[key] = readBucket(raw.days[key]);
    }
  }

  if (raw.notifyState && typeof raw.notifyState === "object") {
    store.notifyState.dayDate = typeof raw.notifyState.dayDate === "string" ? raw.notifyState.dayDate : "";
    store.notifyState.dayLevel = clamp(num(raw.notifyState.dayLevel, 0), 0, 2);
    if (raw.notifyState.sessions && typeof raw.notifyState.sessions === "object") {
      for (const key of Object.keys(raw.notifyState.sessions)) {
        store.notifyState.sessions[key] = clamp(num(raw.notifyState.sessions[key], 0), 0, 2);
      }
    }
  }
  return store;
}

function loadStore() {
  if (cache) return Promise.resolve(cache);
  if (!loadPromise) {
    loadPromise = (async () => {
      let text = "";
      try {
        const result = await hostCall("host.fs.read", { path: STORE_PATH });
        text = (result && result.content) || "";
      } catch (error) {
        text = "";
      }
      let parsed = null;
      if (text && text.trim()) {
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          log("用量数据不是合法 JSON，已重建：" + error.message);
          parsed = null;
        }
      }
      cache = normalizeStore(parsed);
      pruneStore(cache);
      return cache;
    })();
  }
  return loadPromise;
}

function pruneStore(store) {
  const days = Object.keys(store.days).sort();
  if (days.length > MAX_DAYS) {
    for (const key of days.slice(0, days.length - MAX_DAYS)) delete store.days[key];
  }
  const sessionKeys = Object.keys(store.sessions);
  if (sessionKeys.length > MAX_SESSIONS) {
    sessionKeys.sort((a, b) => num(store.sessions[a].updatedAt, 0) - num(store.sessions[b].updatedAt, 0));
    for (const key of sessionKeys.slice(0, sessionKeys.length - MAX_SESSIONS)) {
      delete store.sessions[key];
      delete store.sessionModels[key];
      delete store.notifyState.sessions[key];
    }
  }
}

/**
 * 同一轮事件循环里的多次改动合并成一次写盘，但不做时间延迟：
 * 插件进程可能随时被宿主回收（停用 / 空闲 / App 退出），延迟写盘会丢最后一次改动。
 */
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setImmediate(() => {
    saveTimer = null;
    void flushSave();
  });
  if (typeof saveTimer.unref === "function") saveTimer.unref();
}

function flushSave() {
  if (!cache) return Promise.resolve();
  pruneStore(cache);
  const snapshot = JSON.stringify(cache);
  writeChain = writeChain
    .then(() => hostCall("host.fs.write", { path: STORE_PATH, content: snapshot }))
    .catch((error) => {
      log("写入用量数据失败：" + (error && error.message));
    });
  return writeChain;
}

/* ------------------------------------------------------------------ *
 * 分桶与花费
 * ------------------------------------------------------------------ */

function emptyBucket() {
  return { models: {} };
}

function addTokens(bucket, model, tokens) {
  let key = cleanModel(model) || "unknown";
  let entry = bucket.models[key];
  if (!entry) {
    if (Object.keys(bucket.models).length >= MAX_MODELS_PER_BUCKET) {
      key = "other";
      entry = bucket.models[key];
    }
  }
  if (!entry) {
    entry = { input: 0, output: 0, cached: 0, requests: 0 };
    bucket.models[key] = entry;
  }
  entry.input += Math.max(0, Math.round(num(tokens.input, 0)));
  entry.output += Math.max(0, Math.round(num(tokens.output, 0)));
  entry.cached += Math.max(0, Math.round(num(tokens.cached, 0)));
  entry.requests += 1;
}

function bucketTotals(bucket) {
  const totals = { input: 0, output: 0, cached: 0, requests: 0 };
  if (!bucket || !bucket.models) return totals;
  for (const key of Object.keys(bucket.models)) {
    const item = bucket.models[key];
    totals.input += item.input;
    totals.output += item.output;
    totals.cached += item.cached;
    totals.requests += item.requests;
  }
  return totals;
}

/** 单价：优先使用者保存的单价表；缺 cache 时按输入价 10% 计。 */
function priceOf(store, model) {
  const key = cleanModel(model);
  if (!key) return null;
  const item = store.settings.prices[key];
  if (!item) return null;
  const input = num(item.input, 0);
  const output = num(item.output, 0);
  if (input <= 0 && output <= 0) return null;
  const cache = item.cache === undefined || item.cache === null ? input * 0.1 : num(item.cache, 0);
  return { input: input, output: output, cache: cache };
}

function costOfTokens(price, tokens) {
  if (!price) return 0;
  const input = Math.max(0, num(tokens.input, 0));
  const cached = Math.min(input, Math.max(0, num(tokens.cached, 0)));
  const output = Math.max(0, num(tokens.output, 0));
  return ((input - cached) / 1000000) * price.input + (cached / 1000000) * price.cache + (output / 1000000) * price.output;
}

function costOfBucket(store, bucket) {
  let cost = 0;
  let priced = 0;
  let unpriced = 0;
  const unpricedModels = [];
  if (!bucket || !bucket.models) return { cost: 0, priced: 0, unpriced: 0, unpricedModels: unpricedModels };
  for (const key of Object.keys(bucket.models)) {
    const item = bucket.models[key];
    const price = priceOf(store, key);
    const volume = item.input + item.output;
    if (!price) {
      unpriced += volume;
      if (volume > 0 && unpricedModels.indexOf(key) < 0) unpricedModels.push(key);
      continue;
    }
    priced += volume;
    cost += costOfTokens(price, item);
  }
  return { cost: cost, priced: priced, unpriced: unpriced, unpricedModels: unpricedModels };
}

/* ------------------------------------------------------------------ *
 * 卡片构建器（手写 Adaptive Card 节点，字段与 SDK Card 一致）
 * ------------------------------------------------------------------ */

function compactObj(source) {
  const out = {};
  for (const key of Object.keys(source)) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

const C = {
  text: function (text, o) {
    o = o || {};
    return compactObj({
      type: "TextBlock",
      text: String(text == null ? "" : text),
      size: o.size,
      weight: o.weight,
      color: o.color,
      isSubtle: o.subtle,
      horizontalAlignment: o.align,
      maxLines: o.maxLines,
      lineHeight: o.lineHeight,
      strike: o.strike,
      flex: o.flex,
      padding: o.padding,
      margin: o.margin
    });
  },
  row: function (items, o) {
    o = o || {};
    return compactObj({
      type: "Row",
      items: items.filter(Boolean),
      gap: o.gap,
      verticalAlignment: o.valign,
      minHeight: o.minHeight,
      padding: o.padding,
      margin: o.margin
    });
  },
  column: function (items, o) {
    o = o || {};
    return compactObj({
      type: "Column",
      items: items.filter(Boolean),
      width: o.width,
      gap: o.gap,
      verticalContentAlignment: o.valign,
      horizontalAlignment: o.align,
      separator: o.separator,
      flex: o.flex,
      padding: o.padding
    });
  },
  container: function (items, o) {
    o = o || {};
    return compactObj({
      type: "Container",
      items: items.filter(Boolean),
      style: o.style,
      cornerRadius: o.radius,
      border: o.border,
      bleed: o.bleed,
      gap: o.gap,
      padding: o.padding
    });
  },
  icon: function (name, o) {
    o = o || {};
    return compactObj({ type: "Image", icon: name, size: o.size, color: o.color });
  },
  progress: function (value, o) {
    o = o || {};
    const percent = clamp(num(value, 0), 0, 100);
    // 宿主把 0.0001~1.0 当成「比例」乘 100，所以极小的百分比要抬出这个区间，否则 0.5% 会变成 50%。
    const safe = percent <= 0 ? 0 : percent <= 1 ? 1.01 : percent;
    return compactObj({
      type: "ProgressBar",
      value: safe,
      color: o.color,
      trackColor: o.trackColor,
      height: o.height,
      showPercent: o.showPercent,
      text: o.text,
      cornerRadius: o.radius
    });
  },
  facts: function (pairs, o) {
    o = o || {};
    return compactObj({
      type: "FactSet",
      facts: pairs.map(function (pair) {
        return { title: String(pair[0]), value: String(pair[1]) };
      }),
      size: o.size,
      gap: o.gap
    });
  },
  badge: function (text, style, o) {
    o = o || {};
    return compactObj({ type: "Badge", text: String(text), style: style || "Default", icon: o.icon, size: o.size, border: o.border });
  },
  divider: function (spacing) {
    return { type: "Divider", spacing: spacing || "Medium" };
  },
  fill: function () {
    return { type: "Spacer", flex: 1 };
  },
  spacer: function (height) {
    return compactObj({ type: "Spacer", height: height });
  },
  button: function (title, o) {
    o = o || {};
    return compactObj({
      type: "ActionButton",
      title: String(title),
      action: o.action || "submit",
      id: o.id,
      url: o.url,
      value: o.value,
      icon: o.icon,
      style: o.style,
      color: o.color
    });
  },
  input: function (id, o) {
    o = o || {};
    return compactObj({
      type: "Input.text",
      id: id,
      label: o.label,
      placeholder: o.placeholder,
      defaultValue: o.defaultValue,
      isMultiline: o.multiline
    });
  },
  toggle: function (id, o) {
    o = o || {};
    return compactObj({ type: "Input.toggle", id: id, label: o.label, hint: o.hint, defaultValue: o.defaultValue });
  },
  build: function (body, o) {
    o = o || {};
    return compactObj({
      type: "AdaptiveCard",
      version: "1.5",
      gap: o.gap === undefined ? 8 : o.gap,
      compact: o.compact,
      body: body.filter(Boolean)
    });
  }
};

/* ------------------------------------------------------------------ *
 * 统计汇总（面板 / 工具栏 / 工具共用）
 * ------------------------------------------------------------------ */

function hostPrice(ctx, model) {
  const input = num(ctx && ctx.modelInputCostUsdPerM, 0);
  const output = num(ctx && ctx.modelOutputCostUsdPerM, 0);
  const cache = num(ctx && ctx.modelCacheReadCostUsdPerM, 0);
  if (input <= 0 && output <= 0) return null;
  return { input: input, output: output, cache: cache > 0 ? cache : input * 0.1 };
}

function sessionSnapshot(store, ctx, sessionId) {
  const model = cleanModel(ctx && ctx.model);
  const tokens = {
    input: Math.max(0, Math.round(num(ctx && ctx.totalInputTokens, 0))),
    output: Math.max(0, Math.round(num(ctx && ctx.totalOutputTokens, 0))),
    cached: Math.max(0, Math.round(num(ctx && ctx.totalCachedTokens, 0)))
  };
  const calls = Math.max(0, Math.round(num(ctx && ctx.callCount, 0)));
  const savedPrice = priceOf(store, model);
  const hostProvided = hostPrice(ctx, model);
  const price = savedPrice || hostProvided;
  const priceSource = savedPrice ? "saved" : hostProvided ? "host" : "none";
  const cost = price ? costOfTokens(price, tokens) : 0;

  const contextUsed = Math.max(0, Math.round(num(ctx && ctx.contextUsedTokens, 0)));
  const contextLimit = Math.max(0, Math.round(num(ctx && ctx.contextLimitTokens, 0)));
  const contextPercent = contextLimit > 0 ? clamp((contextUsed / contextLimit) * 100, 0, 100) : 0;
  const cacheRate = tokens.input > 0 ? clamp((tokens.cached / tokens.input) * 100, 0, 100) : 0;

  const recorded = store.sessions[sessionId] || null;
  const recordedTotals = recorded ? bucketTotals(recorded.bucket) : { input: 0, output: 0, cached: 0, requests: 0 };

  return {
    sessionId: sessionId,
    model: model,
    tokens: tokens,
    calls: calls,
    cost: cost,
    price: price,
    priceSource: priceSource,
    contextUsed: contextUsed,
    contextLimit: contextLimit,
    contextPercent: contextPercent,
    cacheRate: cacheRate,
    recordedTotals: recordedTotals,
    turns: Math.max(0, Math.round(num(ctx && ctx.userTurnCount, 0))),
    agentState: String((ctx && ctx.agentState) || ""),
    sessionMode: String((ctx && ctx.sessionMode) || ""),
    refreshReason: String((ctx && ctx.refreshReason) || "")
  };
}

function daySnapshot(store, date) {
  const bucket = store.days[date] || emptyBucket();
  const totals = bucketTotals(bucket);
  const costInfo = costOfBucket(store, bucket);
  return { date: date, tokens: totals, cost: costInfo.cost, unpriced: costInfo.unpriced, unpricedModels: costInfo.unpricedModels };
}

function recentDays(store, count) {
  const keys = Object.keys(store.days).sort();
  const picked = keys.slice(Math.max(0, keys.length - count));
  return picked.map(function (key) {
    return daySnapshot(store, key);
  });
}

function budgetState(store, snapshot, today) {
  const settings = store.settings;
  const daily = settings.dailyBudget;
  const session = settings.sessionBudget;
  return {
    dailyBudget: daily,
    dailyRatio: daily > 0 ? today.cost / daily : 0,
    sessionBudget: session,
    sessionRatio: session > 0 ? snapshot.cost / session : 0
  };
}

/* ------------------------------------------------------------------ *
 * 卡片：主面板
 * ------------------------------------------------------------------ */

function groupBox(icon, title, trailing, items) {
  return C.container(
    [
      C.row(
        [
          C.icon(icon, { size: 14, color: "Subtle" }),
          C.text(title, { size: 14, subtle: true, flex: 1 }),
          C.text(trailing, { size: 14, weight: "Bolder" })
        ],
        { gap: 6 }
      ),
      C.divider("None")
    ].concat(items),
    { style: "Emphasis", radius: 12, padding: 12, gap: 8, border: false }
  );
}

function reportText(store, snap, today, week) {
  const lines = [];
  lines.push("用量罗盘 · " + dayKey());
  lines.push("模型：" + (snap.model || "未选模型"));
  lines.push("本会话：" + fmtCost(snap.cost) + "（输入 " + fmtInt(snap.tokens.input) + " / 输出 " + fmtInt(snap.tokens.output) + " / 缓存 " + fmtInt(snap.tokens.cached) + "）");
  lines.push("上下文：" + fmtInt(snap.contextUsed) + " / " + fmtInt(snap.contextLimit) + "（" + fmtPercent(snap.contextPercent) + "）");
  lines.push("今日：" + fmtCost(today.cost) + (store.settings.dailyBudget > 0 ? " / 预算 " + fmtCost(store.settings.dailyBudget) : ""));
  lines.push("近 7 天：" + fmtCost(week.cost));
  return lines.join("\n");
}

function mainCard(store, ctx, sessionId) {
  const snap = sessionSnapshot(store, ctx, sessionId);
  const today = daySnapshot(store, dayKey());
  const weekDays = recentDays(store, 7);
  let weekCost = 0;
  for (const item of weekDays) weekCost += item.cost;
  const budget = budgetState(store, snap, today);

  const compact = C.row(
    [
      C.icon("compass", { size: 15, color: "Accent" }),
      C.text("用量罗盘", { size: 13, weight: "Bolder" }),
      C.badge(fmtCost(snap.cost), snap.price ? "Accent" : "Subtle", { size: 11, border: false }),
      C.fill(),
      C.text("上下文 " + fmtPercent(snap.contextPercent), { size: 12, subtle: true })
    ],
    { gap: 6 }
  );

  const headerIcon = C.container([C.icon("compass", { size: 18, color: "Accent" })], {
    style: "Accent",
    radius: 14,
    padding: 5,
    border: false
  });
  const subtitle = (snap.model || "未选模型") + " · " + fmtInt(snap.calls) + " 次调用" + (snap.turns > 0 ? " / " + fmtInt(snap.turns) + " 轮" : "");
  const header = C.row(
    [
      headerIcon,
      C.column([C.text("用量罗盘", { size: 18, weight: "Bolder" }), C.text(subtitle, { size: 12, subtle: true })], { flex: 1, gap: 2 }),
      C.text(fmtCost(snap.cost), { size: 26, weight: "Bolder" })
    ],
    { gap: 10 }
  );

  // 上下文压力
  let contextGroup;
  if (snap.contextLimit > 0) {
    const color = snap.contextPercent >= 90 ? "Attention" : snap.contextPercent >= 70 ? "Warning" : "Good";
    contextGroup = groupBox("activity", "上下文压力", fmtPercent(snap.contextPercent), [
      C.progress(snap.contextPercent, { color: color, height: 6 }),
      C.facts(
        [
          ["已用", fmtInt(snap.contextUsed)],
          ["上限", fmtInt(snap.contextLimit)],
          ["剩余", fmtInt(Math.max(0, snap.contextLimit - snap.contextUsed))]
        ],
        { size: 13 }
      )
    ]);
  } else {
    contextGroup = groupBox("activity", "上下文压力", "未知", [
      C.text("当前模型没有提供上下文上限，只显示已用量。", { size: 12, subtle: true }),
      C.facts([["已用", fmtInt(snap.contextUsed)]], { size: 13 })
    ]);
  }

  // 本会话 Token
  const sessionFacts = [
    ["输入", fmtInt(snap.tokens.input)],
    ["输出", fmtInt(snap.tokens.output)],
    ["缓存读取", fmtInt(snap.tokens.cached)],
    ["缓存命中率", snap.tokens.input > 0 ? fmtPercent(snap.cacheRate) : "—"],
    ["调用次数", fmtInt(snap.calls)]
  ];
  if (snap.price) {
    sessionFacts.push(["单价 / 百万", fmtCost(snap.price.input) + " 入 · " + fmtCost(snap.price.output) + " 出"]);
  }
  const sessionItems = [C.facts(sessionFacts, { size: 13 })];
  if (!snap.price && (snap.tokens.input > 0 || snap.tokens.output > 0)) {
    sessionItems.push(C.text("当前模型没有单价，花费按 $0 计；在下面「设置预算」里给「" + (snap.model || "当前模型") + "」填一次单价即可。", { size: 11, subtle: true }));
  }
  const sessionGroup = groupBox("database", "本会话 Token", fmtCompact(snap.tokens.input + snap.tokens.output), sessionItems);

  // 今日累计
  const todayItems = [];
  if (budget.dailyBudget > 0) {
    const ratio = clamp(budget.dailyRatio * 100, 0, 100);
    const color = ratio >= 100 ? "Attention" : ratio >= store.settings.warnRatio * 100 ? "Warning" : "Good";
    todayItems.push(C.progress(ratio, { color: color, height: 6 }));
    todayItems.push(C.text(fmtCost(today.cost) + " / 预算 " + fmtCost(budget.dailyBudget) + "（" + fmtPercent(ratio) + "）", { size: 12, subtle: true }));
  } else {
    todayItems.push(C.text("未设每日预算；点下面「设置预算」可设上限，超了会通知。", { size: 12, subtle: true }));
  }
  todayItems.push(
    C.facts(
      [
        ["今日请求", fmtInt(today.tokens.requests)],
        ["今日输入", fmtInt(today.tokens.input)],
        ["今日输出", fmtInt(today.tokens.output)],
        ["近 7 天", fmtCost(weekCost)]
      ],
      { size: 13 }
    )
  );
  if (today.tokens.requests > 0) {
    // agent.request.finished 不带缓存 token 数，日累计只能按未缓存价算，会比本会话的花费略高。
    todayItems.push(C.text("今日累计由 hook 按未缓存价估算（hook 载荷不带缓存 token 数），与本会话的花费可能略有出入。", { size: 11, subtle: true }));
  }
  if (today.unpriced > 0) {
    todayItems.push(C.text("有 " + fmtCompact(today.unpriced) + " token 的模型还没设单价（" + today.unpricedModels.slice(0, 3).join("、") + "），这部分花费按 $0 计。", { size: 11, subtle: true }));
  }
  const todayGroup = groupBox("calendar", "今日累计", fmtCost(today.cost), todayItems);

  const buttons = C.row(
    [
      C.button("设置预算", { action: "submit", id: "open-settings", icon: "sliders", style: "Accent" }),
      C.button("复制报表", { action: "copy", value: reportText(store, snap, today, { cost: weekCost }), icon: "copy" }),
      C.fill(),
      C.button("刷新", { action: "refresh", icon: "refresh-cw" })
    ],
    { gap: 8 }
  );

  return C.build([header, contextGroup, sessionGroup, todayGroup, buttons], { compact: compact, gap: 10 });
}

/* ------------------------------------------------------------------ *
 * 卡片：预算与单价设置
 * ------------------------------------------------------------------ */

function settingsCard(store, ctx) {
  const settings = store.settings;
  const model = cleanModel(ctx && ctx.model);
  const saved = model ? settings.prices[model] : null;
  const body = [
    C.row(
      [
        C.icon("sliders", { size: 16, color: "Accent" }),
        C.text("预算与单价", { size: 16, weight: "Bolder", flex: 1 }),
        C.badge(model || "未选模型", "Subtle", { size: 11, border: false })
      ],
      { gap: 6 }
    ),
    C.input("dailyBudget", { label: "每日预算（美元，0 关闭）", placeholder: "0", defaultValue: String(settings.dailyBudget) }),
    C.input("sessionBudget", { label: "单会话预算（美元，0 关闭）", placeholder: "0", defaultValue: String(settings.sessionBudget) }),
    C.input("warnRatio", { label: "提醒阈值（0.1–1，0.8 表示用掉 80% 时提醒）", placeholder: "0.8", defaultValue: String(settings.warnRatio) }),
    C.toggle("notify", { label: "超预算发系统通知", hint: "达到阈值与超出时各提醒一次，每天 / 每会话各一次", defaultValue: !!settings.notify }),
    C.divider("Small"),
    C.text("模型单价（每百万 token，美元）", { size: 12, subtle: true }),
    C.input("model", { label: "模型名（留空 = 当前会话的模型）", placeholder: model || "例如 claude-sonnet-4", defaultValue: model }),
    C.input("inputPrice", { label: "输入单价", placeholder: "例如 0.27", defaultValue: saved ? String(saved.input) : "" }),
    C.input("outputPrice", { label: "输出单价", placeholder: "例如 1.1", defaultValue: saved ? String(saved.output) : "" }),
    C.input("cachePrice", { label: "缓存读取单价（留空按输入价 10%）", placeholder: "可留空", defaultValue: saved && saved.cache !== undefined ? String(saved.cache) : "" }),
    C.row(
      [
        C.button("保存", { action: "submit", id: "save-settings", style: "Accent", icon: "check" }),
        C.fill(),
        C.button("返回", { action: "submit", id: "cancel-settings", icon: "arrow-left" })
      ],
      { gap: 8 }
    ),
    C.text("单价两个都留空表示不改；都填 0 表示删除该模型单价。", { size: 11, subtle: true })
  ];
  return C.build(body, { gap: 8 });
}

/* ------------------------------------------------------------------ *
 * 设置写入
 * ------------------------------------------------------------------ */

function readNumberField(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const text = String(value).trim();
  if (!text) return fallback;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return fallback;
  return parsed;
}

function applySettingsForm(store, formValues, ctx) {
  const values = formValues && typeof formValues === "object" ? formValues : {};
  const settings = store.settings;
  const changed = [];

  const daily = readNumberField(values.dailyBudget, settings.dailyBudget);
  const clampedDaily = clamp(daily, 0, 100000);
  if (clampedDaily !== settings.dailyBudget) {
    settings.dailyBudget = clampedDaily;
    changed.push("dailyBudget");
  }

  const sessionBudget = readNumberField(values.sessionBudget, settings.sessionBudget);
  const clampedSession = clamp(sessionBudget, 0, 100000);
  if (clampedSession !== settings.sessionBudget) {
    settings.sessionBudget = clampedSession;
    changed.push("sessionBudget");
  }

  const warnRatio = readNumberField(values.warnRatio, settings.warnRatio);
  const clampedRatio = clamp(warnRatio, 0.1, 1);
  if (clampedRatio !== settings.warnRatio) {
    settings.warnRatio = clampedRatio;
    changed.push("warnRatio");
  }

  if (values.notify !== undefined) {
    const next = values.notify === true || values.notify === "true" || values.notify === 1 || values.notify === "1";
    if (next !== settings.notify) {
      settings.notify = next;
      changed.push("notify");
    }
  }

  const model = cleanModel(values.model) || cleanModel(ctx && ctx.model);
  if (model && (values.inputPrice !== undefined || values.outputPrice !== undefined || values.cachePrice !== undefined)) {
    const rawInput = String(values.inputPrice == null ? "" : values.inputPrice).trim();
    const rawOutput = String(values.outputPrice == null ? "" : values.outputPrice).trim();
    const rawCache = String(values.cachePrice == null ? "" : values.cachePrice).trim();
    if (rawInput === "" && rawOutput === "" && rawCache === "") {
      // 全部留空：不改
    } else {
      const input = clamp(readNumberField(rawInput, 0), 0, 100000);
      const output = clamp(readNumberField(rawOutput, 0), 0, 100000);
      if (input <= 0 && output <= 0) {
        if (settings.prices[model]) {
          delete settings.prices[model];
          changed.push("price:" + model);
        }
      } else {
        const entry = { input: input, output: output };
        if (rawCache !== "") entry.cache = clamp(readNumberField(rawCache, 0), 0, 100000);
        settings.prices[model] = entry;
        changed.push("price:" + model);
      }
    }
  }
  return changed;
}

/* ------------------------------------------------------------------ *
 * 预算提醒
 * ------------------------------------------------------------------ */

async function notify(title, body, key) {
  try {
    await hostCall("host.notify", { title: title.slice(0, 100), body: body.slice(0, 1000), key: key });
  } catch (error) {
    log("通知发送失败：" + (error && error.message));
  }
}

async function checkBudgets(store, sessionId) {
  const settings = store.settings;
  if (!settings.notify) return;
  const today = dayKey();
  const state = store.notifyState;

  if (settings.dailyBudget > 0) {
    const day = daySnapshot(store, today);
    const level = day.cost >= settings.dailyBudget ? 2 : day.cost >= settings.dailyBudget * settings.warnRatio ? 1 : 0;
    if (state.dayDate !== today) {
      state.dayDate = today;
      state.dayLevel = 0;
    }
    if (level > state.dayLevel) {
      state.dayLevel = level;
      const title = level === 2 ? "今日预算已用完" : "今日预算接近上限";
      const body = "今日已花 " + fmtCost(day.cost) + "，预算 " + fmtCost(settings.dailyBudget) + "（" + fmtPercent((day.cost / settings.dailyBudget) * 100) + "）。";
      await notify(title, body, "budget-day");
    }
  }

  if (settings.sessionBudget > 0 && sessionId) {
    const record = store.sessions[sessionId];
    if (record) {
      const cost = costOfBucket(store, record.bucket).cost;
      const level = cost >= settings.sessionBudget ? 2 : cost >= settings.sessionBudget * settings.warnRatio ? 1 : 0;
      const previous = num(state.sessions[sessionId], 0);
      if (level > previous) {
        state.sessions[sessionId] = level;
        const title = level === 2 ? "本会话预算已用完" : "本会话预算接近上限";
        const body = "本会话已花 " + fmtCost(cost) + "，预算 " + fmtCost(settings.sessionBudget) + "。";
        await notify(title, body, "budget-session");
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * 面板与工具栏 handler
 * ------------------------------------------------------------------ */

async function handleCard(args) {
  const payload = args && typeof args === "object" ? args : {};
  const ctx = payload.context && typeof payload.context === "object" ? payload.context : {};
  const sessionId = String(ctx.sessionId || "");
  const kind = payload.kind === "action" ? "action" : "render";
  const actionId = kind === "action" && payload.action ? String(payload.action.id || "") : "";
  const store = await loadStore();

  if (kind === "action") {
    if (actionId === "open-settings") return settingsCard(store, ctx);
    if (actionId === "cancel-settings") return mainCard(store, ctx, sessionId);
    if (actionId === "save-settings") {
      const changed = applySettingsForm(store, payload.formValues, ctx);
      scheduleSave();
      emit("compass.changed", { reason: "settings", changed: changed });
      return mainCard(store, ctx, sessionId);
    }
  }
  return mainCard(store, ctx, sessionId);
}

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

function unpricedModelsOf(store) {
  const seen = {};
  for (const key of Object.keys(store.days)) {
    const bucket = store.days[key];
    for (const model of Object.keys(bucket.models)) {
      const item = bucket.models[model];
      if (item.input + item.output <= 0) continue;
      if (priceOf(store, model)) continue;
      seen[model] = true;
    }
  }
  return Object.keys(seen);
}

async function toolReport(args) {
  const store = await loadStore();
  const days = clamp(Math.round(num(args && args.days, 7)), 1, 14);
  const sessionId = String((args && args.sessionId) || "");
  const today = daySnapshot(store, dayKey());
  const recent = recentDays(store, days);
  let totalCost = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalRequests = 0;
  for (const item of recent) {
    totalCost += item.cost;
    totalInput += item.tokens.input;
    totalOutput += item.tokens.output;
    totalRequests += item.tokens.requests;
  }
  const result = {
    date: dayKey(),
    today: {
      costUsd: Math.round(today.cost * 1e6) / 1e6,
      inputTokens: today.tokens.input,
      outputTokens: today.tokens.output,
      cachedTokens: today.tokens.cached,
      requests: today.tokens.requests,
      dailyBudgetUsd: store.settings.dailyBudget
    },
    recent: {
      days: recent.map(function (item) {
        return { date: item.date, costUsd: Math.round(item.cost * 1e6) / 1e6, inputTokens: item.tokens.input, outputTokens: item.tokens.output, requests: item.tokens.requests };
      }),
      costUsd: Math.round(totalCost * 1e6) / 1e6,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      requests: totalRequests
    },
    settings: {
      dailyBudgetUsd: store.settings.dailyBudget,
      sessionBudgetUsd: store.settings.sessionBudget,
      warnRatio: store.settings.warnRatio,
      notify: store.settings.notify,
      pricedModels: Object.keys(store.settings.prices)
    },
    unpricedModels: unpricedModelsOf(store).slice(0, 10)
  };
  if (sessionId) {
    const record = store.sessions[sessionId];
    if (record) {
      const totals = bucketTotals(record.bucket);
      result.session = {
        sessionId: sessionId,
        title: record.title,
        inputTokens: totals.input,
        outputTokens: totals.output,
        cachedTokens: totals.cached,
        requests: totals.requests,
        costUsd: Math.round(costOfBucket(store, record.bucket).cost * 1e6) / 1e6
      };
    } else {
      result.session = { sessionId: sessionId, found: false };
    }
  }
  return result;
}

async function toolSetBudget(args) {
  const store = await loadStore();
  const settings = store.settings;
  const changed = [];

  if (args.dailyBudget !== undefined) {
    const next = clamp(num(args.dailyBudget, settings.dailyBudget), 0, 100000);
    if (next !== settings.dailyBudget) {
      settings.dailyBudget = next;
      changed.push("dailyBudget");
    }
  }
  if (args.sessionBudget !== undefined) {
    const next = clamp(num(args.sessionBudget, settings.sessionBudget), 0, 100000);
    if (next !== settings.sessionBudget) {
      settings.sessionBudget = next;
      changed.push("sessionBudget");
    }
  }
  if (args.warnRatio !== undefined) {
    const next = clamp(num(args.warnRatio, settings.warnRatio), 0.1, 1);
    if (next !== settings.warnRatio) {
      settings.warnRatio = next;
      changed.push("warnRatio");
    }
  }
  if (args.notify !== undefined) {
    const next = !!args.notify;
    if (next !== settings.notify) {
      settings.notify = next;
      changed.push("notify");
    }
  }
  const model = cleanModel(args.model);
  if (model && (args.inputPrice !== undefined || args.outputPrice !== undefined || args.cachePrice !== undefined)) {
    const input = clamp(num(args.inputPrice, 0), 0, 100000);
    const output = clamp(num(args.outputPrice, 0), 0, 100000);
    if (input <= 0 && output <= 0) {
      if (settings.prices[model]) {
        delete settings.prices[model];
        changed.push("price:" + model);
      }
    } else {
      const entry = { input: input, output: output };
      if (args.cachePrice !== undefined) entry.cache = clamp(num(args.cachePrice, 0), 0, 100000);
      settings.prices[model] = entry;
      changed.push("price:" + model);
    }
  }
  if (changed.length === 0) {
    return { changed: [], message: "没有可改的字段：dailyBudget / sessionBudget / warnRatio / notify / model+inputPrice+outputPrice(+cachePrice)。", settings: settings };
  }
  scheduleSave();
  emit("compass.changed", { reason: "settings", changed: changed });
  return {
    changed: changed,
    settings: {
      dailyBudgetUsd: settings.dailyBudget,
      sessionBudgetUsd: settings.sessionBudget,
      warnRatio: settings.warnRatio,
      notify: settings.notify,
      pricedModels: Object.keys(settings.prices)
    }
  };
}

async function toolCompare(args) {
  const store = await loadStore();
  const inputTokens = Math.max(0, Math.round(num(args && args.inputTokens, 0)));
  const outputTokens = Math.max(0, Math.round(num(args && args.outputTokens, 0)));
  const cacheTokens = Math.min(inputTokens, Math.max(0, Math.round(num(args && args.cacheTokens, 0))));
  const rows = [];
  for (const model of Object.keys(store.settings.prices)) {
    const price = priceOf(store, model);
    if (!price) continue;
    const cost = costOfTokens(price, { input: inputTokens, output: outputTokens, cached: cacheTokens });
    rows.push({
      model: model,
      costUsd: Math.round(cost * 1e6) / 1e6,
      inputPriceUsdPerM: price.input,
      outputPriceUsdPerM: price.output,
      cachePriceUsdPerM: price.cache
    });
  }
  rows.sort(function (a, b) {
    return a.costUsd - b.costUsd;
  });
  return {
    inputTokens: inputTokens,
    outputTokens: outputTokens,
    cacheTokens: cacheTokens,
    ranked: rows,
    cheapest: rows.length > 0 ? rows[0].model : null,
    unpricedModels: unpricedModelsOf(store).slice(0, 10),
    message: rows.length === 0 ? "还没有任何模型单价，先用 set_budget 给至少一个模型填 inputPrice / outputPrice。" : undefined
  };
}

/* ------------------------------------------------------------------ *
 * 配置页 handler
 * ------------------------------------------------------------------ */

async function configRead() {
  const store = await loadStore();
  const today = daySnapshot(store, dayKey());
  return {
    settings: store.settings,
    today: { date: today.date, cost: today.cost, tokens: today.tokens, unpricedModels: today.unpricedModels },
    knownModels: unpricedModelsOf(store).concat(Object.keys(store.settings.prices)).slice(0, 40),
    sessions: Object.keys(store.sessions).length,
    days: Object.keys(store.days).length
  };
}

async function configSave(args) {
  const store = await loadStore();
  const input = args && typeof args === "object" ? args : {};
  const settings = readSettings({
    dailyBudget: input.dailyBudget,
    sessionBudget: input.sessionBudget,
    warnRatio: input.warnRatio,
    notify: input.notify,
    prices: input.prices
  });
  store.settings = settings;
  scheduleSave();
  emit("compass.changed", { reason: "config" });
  return { ok: true, settings: store.settings };
}

async function configClear(args) {
  const store = await loadStore();
  const scope = String((args && args.scope) || "usage");
  if (scope === "all") {
    cache = blankStore();
  } else {
    store.sessions = {};
    store.sessionModels = {};
    store.days = {};
    store.notifyState = { dayDate: "", dayLevel: 0, sessions: {} };
  }
  scheduleSave();
  emit("compass.changed", { reason: "clear", scope: scope });
  return { ok: true, scope: scope };
}

async function configExport() {
  const store = await loadStore();
  return { json: JSON.stringify(store, null, 2) };
}

/* ------------------------------------------------------------------ *
 * Hook handler
 * ------------------------------------------------------------------ */

function sessionTitleOf(payload) {
  const title = payload && payload.title;
  return typeof title === "string" ? title.slice(0, MAX_TITLE) : "";
}

/** 会话标题只在新建记录时查一次（agent.* 载荷不带标题）；查不到就不再重试。 */
async function lookupSessionTitle(sessionId) {
  try {
    const result = await hostCall("host.chat.listSessions", { limit: MAX_SESSION_LOOKUPS });
    const list = (result && result.sessions) || [];
    for (const item of list) {
      if (item && item.id === sessionId) return String(item.title || "").slice(0, MAX_TITLE);
    }
  } catch (error) {
    log("读取会话标题失败：" + (error && error.message));
  }
  return "";
}

async function hookRequestFinished(args) {
  const payload = args && typeof args === "object" ? args : {};
  const sessionId = String(payload.sessionId || "");
  if (!sessionId) return null;
  const input = Math.max(0, Math.round(num(payload.inputTokens, 0)));
  const output = Math.max(0, Math.round(num(payload.outputTokens, 0)));
  if (input === 0 && output === 0) return null;

  const store = await loadStore();
  const model = store.sessionModels[sessionId] || "";
  const date = dayKey();
  if (!store.days[date]) store.days[date] = emptyBucket();
  addTokens(store.days[date], model, { input: input, output: output, cached: 0 });

  let record = store.sessions[sessionId];
  if (!record) {
    record = { title: sessionTitleOf(payload), updatedAt: Date.now(), bucket: emptyBucket() };
    store.sessions[sessionId] = record;
    if (!record.title) record.title = await lookupSessionTitle(sessionId);
  }
  record.updatedAt = Date.now();
  addTokens(record.bucket, model, { input: input, output: output, cached: 0 });
  scheduleSave();
  await checkBudgets(store, sessionId);
  return null;
}

async function hookModelChanged(args) {
  const payload = args && typeof args === "object" ? args : {};
  const sessionId = String(payload.sessionId || "");
  const model = cleanModel(payload.model);
  if (!sessionId || !model) return null;
  const store = await loadStore();
  if (store.sessionModels[sessionId] === model) return null;
  store.sessionModels[sessionId] = model;
  if (store.sessions[sessionId]) store.sessions[sessionId].updatedAt = Date.now();
  scheduleSave();
  return null;
}

async function hookSessionDeleted(args) {
  const payload = args && typeof args === "object" ? args : {};
  const sessionId = String(payload.sessionId || "");
  if (!sessionId) return null;
  const store = await loadStore();
  let touched = false;
  if (store.sessions[sessionId]) {
    delete store.sessions[sessionId];
    touched = true;
  }
  if (store.sessionModels[sessionId]) {
    delete store.sessionModels[sessionId];
    touched = true;
  }
  if (store.notifyState.sessions[sessionId] !== undefined) {
    delete store.notifyState.sessions[sessionId];
    touched = true;
  }
  if (touched) scheduleSave();
  return null;
}

async function hookAppStarted() {
  const store = await loadStore();
  pruneStore(store);
  scheduleSave();
  return null;
}

/* ------------------------------------------------------------------ *
 * 分发
 * ------------------------------------------------------------------ */

const handlers = {
  "dashboard.render": handleCard,
  "toolbar.open": handleCard,
  "tools.report": toolReport,
  "tools.setBudget": toolSetBudget,
  "tools.compare": toolCompare,
  "config.read": configRead,
  "config.save": configSave,
  "config.clear": configClear,
  "config.export": configExport,
  "hooks.requestFinished": hookRequestFinished,
  "hooks.modelChanged": hookModelChanged,
  "hooks.sessionDeleted": hookSessionDeleted,
  "hooks.appStarted": hookAppStarted
};

function dispatch(message) {
  const handlerName = message.params && message.params.handler;
  const handler = handlers[handlerName];
  if (!handler) {
    write({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: "HANDLER_NOT_FOUND", message: String(handlerName || "") }
    });
    return;
  }
  const args = (message.params && message.params.args) || {};
  Promise.resolve()
    .then(() => handler(args))
    .then(
      (result) => {
        write({ jsonrpc: "2.0", id: message.id, result: result === undefined ? null : result });
      },
      (error) => {
        log("handler " + handlerName + " 失败：" + (error && error.message));
        write({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: (error && error.code) || "PLUGIN_ERROR",
            message: String((error && error.message) || error)
          }
        });
      }
    );
}

function onLine(line) {
  const text = String(line || "").trim();
  if (!text) return;
  let message = null;
  try {
    message = JSON.parse(text);
  } catch (_) {
    return;
  }
  if (!message || typeof message !== "object") return;
  if (message.method && message.id !== undefined && message.id !== null) {
    dispatch(message);
    return;
  }
  if (!message.method && message.id !== undefined && message.id !== null) {
    settle(message);
  }
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", onLine);
log("runtime 已启动");
