(function () {
  "use strict";

  var state = {
    dailyBudget: 0,
    sessionBudget: 0,
    warnRatio: 0.8,
    notify: true,
    prices: {},
    knownModels: [],
    today: null,
    busy: false
  };

  var dom = {};

  function api() {
    return window.aicode || null;
  }

  function invoke(handler, args) {
    var bridge = api();
    if (!bridge) return Promise.reject(new Error("请在 AiVerse 中打开此页面"));
    return bridge.invoke(handler, args || {});
  }

  function toast(text) {
    var bridge = api();
    if (!bridge || !bridge.toast) return;
    try {
      bridge.toast(text);
    } catch (_) {
      /* ignore */
    }
  }

  function fmtInt(value) {
    var n = Math.round(Number(value) || 0);
    return n.toLocaleString("en-US");
  }

  function fmtCost(value) {
    var v = Number(value) || 0;
    if (v <= 0) return "$0";
    if (v < 0.0001) return "<$0.0001";
    if (v < 1) return "$" + v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
    if (v < 100) return "$" + v.toFixed(2);
    return "$" + Math.round(v).toLocaleString("en-US");
  }

  function setSwitch(button, on) {
    button.setAttribute("aria-checked", on ? "true" : "false");
  }

  function isOn(button) {
    return button.getAttribute("aria-checked") === "true";
  }

  function renderPrices() {
    var names = Object.keys(state.prices);
    dom.prices.innerHTML = "";
    if (names.length === 0) {
      var empty = document.createElement("div");
      empty.className = "tc-empty";
      empty.textContent = "还没有模型单价。点下方「新增」填一个，花费才算得出来。";
      dom.prices.appendChild(empty);
      return;
    }
    names.forEach(function (name) {
      var entry = state.prices[name] || {};
      var box = document.createElement("div");
      box.className = "tc-price";
      box.dataset.model = name;

      var head = document.createElement("div");
      head.className = "tc-price-head";
      var label = document.createElement("div");
      label.className = "tc-price-name";
      label.textContent = name;
      var remove = document.createElement("button");
      remove.type = "button";
      remove.className = "tc-btn danger small";
      remove.dataset.act = "remove";
      remove.textContent = "删除";
      head.appendChild(label);
      head.appendChild(remove);

      var grid = document.createElement("div");
      grid.className = "tc-price-grid";
      grid.appendChild(
        field("输入价 / 百万", "input", entry.input, "例如 0.27", name)
      );
      grid.appendChild(
        field("输出价 / 百万", "output", entry.output, "例如 1.1", name)
      );
      grid.appendChild(
        field(
          "缓存价（留空按 10%）",
          "cache",
          entry.cache === undefined ? "" : entry.cache,
          "可留空",
          name
        )
      );

      box.appendChild(head);
      box.appendChild(grid);
      dom.prices.appendChild(box);
    });
  }

  function field(labelText, role, value, placeholder, model) {
    var wrap = document.createElement("label");
    wrap.className = "tc-field";
    var label = document.createElement("span");
    label.className = "tc-label";
    label.textContent = labelText;
    var input = document.createElement("input");
    input.className = "tc-input";
    input.type = "number";
    input.min = "0";
    input.step = "0.01";
    input.inputMode = "decimal";
    input.placeholder = placeholder;
    input.dataset.role = role;
    input.dataset.model = model;
    input.value = value === undefined || value === null ? "" : String(value);
    wrap.appendChild(label);
    wrap.appendChild(input);
    return wrap;
  }

  function readPricesFromDom() {
    var prices = {};
    var boxes = dom.prices.querySelectorAll(".tc-price");
    Array.prototype.forEach.call(boxes, function (box) {
      var model = box.dataset.model || "";
      if (!model) return;
      var inputs = box.querySelectorAll("input[data-role]");
      var entry = { input: 0, output: 0 };
      Array.prototype.forEach.call(inputs, function (input) {
        var role = input.dataset.role;
        var raw = String(input.value || "").trim();
        if (role === "cache") {
          if (raw !== "") entry.cache = Number(raw) || 0;
          return;
        }
        entry[role] = Number(raw) || 0;
      });
      if (entry.input <= 0 && entry.output <= 0) return;
      prices[model] = entry;
    });
    return prices;
  }

  function renderStats(info) {
    dom.stats.innerHTML = "";
    var rows = [];
    if (info && info.today) {
      rows.push(["今日", fmtCost(info.today.cost)]);
      rows.push([
        "今日 Token",
        fmtInt(info.today.tokens.input) + " 入 / " + fmtInt(info.today.tokens.output) + " 出"
      ]);
      rows.push(["今日请求", fmtInt(info.today.tokens.requests)]);
      if (info.today.unpricedModels && info.today.unpricedModels.length > 0) {
        rows.push(["未设单价的模型", info.today.unpricedModels.slice(0, 4).join("、")]);
      }
    }
    rows.push(["已记录会话", fmtInt(info && info.sessions)]);
    rows.push(["已记录天数", fmtInt(info && info.days)]);
    rows.forEach(function (pair) {
      var row = document.createElement("div");
      row.className = "tc-stat-row";
      var left = document.createElement("span");
      left.textContent = pair[0];
      var right = document.createElement("span");
      right.textContent = pair[1];
      row.appendChild(left);
      row.appendChild(right);
      dom.stats.appendChild(row);
    });
  }

  function applyInfo(info) {
    var settings = (info && info.settings) || {};
    state.dailyBudget = Number(settings.dailyBudget) || 0;
    state.sessionBudget = Number(settings.sessionBudget) || 0;
    state.warnRatio = Number(settings.warnRatio) || 0.8;
    state.notify = settings.notify === undefined ? true : !!settings.notify;
    state.prices = settings.prices && typeof settings.prices === "object" ? settings.prices : {};
    state.knownModels = Array.isArray(info && info.knownModels) ? info.knownModels : [];
    state.today = (info && info.today) || null;

    dom.dailyBudget.value = String(state.dailyBudget);
    dom.sessionBudget.value = String(state.sessionBudget);
    dom.warnRatio.value = String(state.warnRatio);
    setSwitch(dom.notify, state.notify);
    renderPrices();
    renderStats(info);
  }

  function reload() {
    return invoke("config.read", {})
      .then(applyInfo)
      .catch(function (error) {
        toast("读取配置失败：" + (error && error.message ? error.message : error));
      });
  }

  function save() {
    if (state.busy) return;
    state.busy = true;
    dom.save.disabled = true;
    var payload = {
      dailyBudget: Number(dom.dailyBudget.value) || 0,
      sessionBudget: Number(dom.sessionBudget.value) || 0,
      warnRatio: Number(dom.warnRatio.value) || 0.8,
      notify: isOn(dom.notify),
      prices: readPricesFromDom()
    };
    invoke("config.save", payload)
      .then(function (result) {
        if (result && result.settings) state.prices = result.settings.prices || {};
        renderPrices();
        toast("已保存");
        return reload();
      })
      .catch(function (error) {
        toast("保存失败：" + (error && error.message ? error.message : error));
      })
      .then(function () {
        state.busy = false;
        dom.save.disabled = false;
      });
  }

  function addPrice() {
    var name = String(dom.newModel.value || "").trim();
    if (!name) {
      toast("先填模型名");
      return;
    }
    if (state.prices[name]) {
      toast("这个模型已经有单价了");
      return;
    }
    state.prices[name] = { input: 0, output: 0 };
    dom.newModel.value = "";
    renderPrices();
    toast("已加到列表，填好单价后点保存");
  }

  function removePrice(name) {
    if (!name) return;
    delete state.prices[name];
    renderPrices();
    toast("已移除，点保存后生效");
  }

  function clearScope(scope) {
    invoke("config.clear", { scope: scope })
      .then(function () {
        toast(scope === "all" ? "已清空全部数据" : "已清空用量记录");
        return reload();
      })
      .catch(function (error) {
        toast("清空失败：" + (error && error.message ? error.message : error));
      });
  }

  function exportJson() {
    invoke("config.export", {})
      .then(function (result) {
        var text = (result && result.json) || "";
        var bridge = api();
        if (!bridge || !bridge.clipboard || !bridge.clipboard.write) {
          toast("当前页面没有剪贴板能力");
          return;
        }
        return bridge.clipboard.write(text).then(function () {
          toast("已复制到剪贴板");
        });
      })
      .catch(function (error) {
        toast("导出失败：" + (error && error.message ? error.message : error));
      });
  }

  function bind() {
    dom.dailyBudget = document.getElementById("dailyBudget");
    dom.sessionBudget = document.getElementById("sessionBudget");
    dom.warnRatio = document.getElementById("warnRatio");
    dom.notify = document.getElementById("notify");
    dom.prices = document.getElementById("prices");
    dom.newModel = document.getElementById("newModel");
    dom.addPrice = document.getElementById("addPrice");
    dom.stats = document.getElementById("stats");
    dom.save = document.getElementById("save");
    dom.export = document.getElementById("export");
    dom.clearUsage = document.getElementById("clearUsage");
    dom.clearAll = document.getElementById("clearAll");

    dom.notify.addEventListener("click", function () {
      setSwitch(dom.notify, !isOn(dom.notify));
    });
    dom.addPrice.addEventListener("click", addPrice);
    dom.newModel.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        addPrice();
      }
    });
    dom.prices.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.dataset || target.dataset.act !== "remove") return;
      var box = target.closest(".tc-price");
      removePrice(box ? box.dataset.model : "");
    });
    dom.save.addEventListener("click", save);
    dom.export.addEventListener("click", exportJson);
    dom.clearUsage.addEventListener("click", function () {
      clearScope("usage");
    });
    dom.clearAll.addEventListener("click", function () {
      clearScope("all");
    });
  }

  function start() {
    bind();
    if (!window.aicode) {
      dom.stats.textContent = "请在 AiVerse 中打开此页面";
      return;
    }
    reload();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
