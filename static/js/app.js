(() => {
  const $ = (sel) => document.querySelector(sel);

  const COLORS = { brand: "#23395d", ink: "#16202d", peak: "#0b8a6a", dip: "#c8325f", news: "#d98e04" };
  const SIGNALS = {
    peak:           { name: "Peak",           color: COLORS.peak, style: "triangle", rotation: 0,   radius: 6 },
    sustained_peak: { name: "Sustained peak", color: COLORS.peak, style: "rectRot",  rotation: 0,   radius: 8 },
    dip:            { name: "Dip",            color: COLORS.dip,  style: "triangle", rotation: 180, radius: 6 },
    sustained_dip:  { name: "Sustained dip",  color: COLORS.dip,  style: "rectRot",  rotation: 0,   radius: 8 },
  };

  const usd0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  const usd2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

  const state = {
    points: [],        // every stored day
    visible: [],       // days inside the chosen range
    from: null,
    to: null,
    selected: null,    // "YYYY-MM-DD"
    chart: null,
    template: "",
    defaultTemplate: "",
  };

  // ---------- helpers ----------
  async function api(path, options = {}) {
    const res = await fetch(path, {
      headers: { "Content-Type": "application/json" },
      ...options,
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = data.error || (data.errors && data.errors.join("; ")) || res.statusText;
      throw new Error(detail);
    }
    return data;
  }

  function h(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) node.append(c);
    return node;
  }

  let toastTimer;
  function toast(message) {
    const el = $("#toast");
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3500);
  }

  const fmtDate = (iso, opts = { year: "numeric", month: "short", day: "numeric", weekday: "short" }) =>
    new Date(iso + "T00:00:00Z").toLocaleDateString("en-US", { ...opts, timeZone: "UTC" });

  function shiftDay(iso, days) {
    const d = new Date(iso + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  const detection = () => ({
    window: +$("#d-window").value || 10,
    tolerance: +$("#d-tolerance").value || 3,
    sustain: +$("#d-sustain").value || 4,
  });

  // ---------- data ----------
  async function loadPrices() {
    const d = detection();
    const q = new URLSearchParams({ window: d.window, tolerance: d.tolerance, sustain: d.sustain });
    state.points = (await api(`/api/prices?${q}`)).points;

    const status = $("#status");
    if (!state.points.length) {
      status.textContent = "No price data yet. Check API_KEY in .env, then press Pull price now.";
      return;
    }
    const last = state.points[state.points.length - 1];
    status.textContent =
      `Latest price ${usd0.format(last.price)} on ${fmtDate(last.date)}. ${state.points.length} days stored.`;
  }

  async function refreshData() {
    await loadPrices();
    if (!state.points.length) return;
    applyRange();
    if (state.selected) renderDay({ keepPrompt: true });
  }

  // ---------- range ----------
  function setRangeDays(days) {
    if (!state.points.length) return;
    const last = state.points[state.points.length - 1].date;
    state.to = last;
    state.from = days === "all" ? state.points[0].date : shiftDay(last, -Number(days));
    applyRange(days);
  }

  function applyRange(activeDays) {
    $("#from").value = state.from;
    $("#to").value = state.to;
    state.visible = state.points.filter((p) => p.date >= state.from && p.date <= state.to);

    document.querySelectorAll(".ranges button").forEach((b) =>
      b.classList.toggle("active", activeDays !== undefined && b.dataset.days === String(activeDays))
    );

    if (state.visible.length < 2) {
      toast("Pick a wider date range (at least two days).");
      return;
    }
    renderChart();
  }

  // ---------- chart ----------
  function look(p) {
    const sel = p.date === state.selected;
    const s = SIGNALS[p.signal];
    if (s) {
      return {
        r: s.radius + (sel ? 2 : 0), style: s.style, rot: s.rotation, bg: s.color,
        border: p.news_count ? COLORS.news : p.signal.startsWith("sustained") ? COLORS.ink : "#fff",
        bw: p.news_count ? 3 : 2,
      };
    }
    if (p.news_count) return { r: 4 + (sel ? 2 : 0), style: "circle", rot: 0, bg: COLORS.news, border: "#fff", bw: 1.5 };
    return { r: sel ? 5 : 0, style: "circle", rot: 0, bg: COLORS.brand, border: "#fff", bw: 2 };
  }
  const pt = (ctx) => state.visible[ctx.dataIndex];

  const selectionPlugin = {
    id: "selection",
    afterDatasetsDraw(chart) {
      const i = state.visible.findIndex((p) => p.date === state.selected);
      const el = i >= 0 && chart.getDatasetMeta(0).data[i];
      if (!el) return;
      const { ctx, chartArea } = chart;
      ctx.save();
      ctx.strokeStyle = COLORS.ink;
      ctx.globalAlpha = 0.45;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(el.x, chartArea.top);
      ctx.lineTo(el.x, chartArea.bottom);
      ctx.stroke();
      ctx.restore();
    },
  };

  function renderChart() {
    const labels = state.visible.map((p) => p.date);
    const data = state.visible.map((p) => p.price);

    if (state.chart) {
      state.chart.data.labels = labels;
      state.chart.data.datasets[0].data = data;
      state.chart.update();
      return;
    }

    state.chart = new Chart($("#chart"), {
      type: "line",
      data: {
        labels,
        datasets: [{
          label: "BTC / USD",
          data,
          borderColor: COLORS.brand,
          borderWidth: 2,
          tension: 0.15,
          fill: false,
          pointStyle: (c) => look(pt(c)).style,
          pointRotation: (c) => look(pt(c)).rot,
          pointRadius: (c) => look(pt(c)).r,
          pointHoverRadius: (c) => Math.max(look(pt(c)).r + 2, 6),
          pointBackgroundColor: (c) => look(pt(c)).bg,
          pointBorderColor: (c) => look(pt(c)).border,
          pointBorderWidth: (c) => look(pt(c)).bw,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        scales: {
          x: {
            grid: { display: false },
            ticks: {
              maxTicksLimit: 8,
              maxRotation: 0,
              callback(value) {
                const iso = this.getLabelForValue(value);
                const long = state.visible.length > 200;
                return fmtDate(iso, long ? { month: "short", year: "2-digit" } : { month: "short", day: "numeric" });
              },
            },
          },
          y: {
            ticks: { callback: (v) => "$" + Math.round(v / 1000) + "k" },
            grid: { color: "#e6eaf0" },
          },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            displayColors: false,
            callbacks: {
              title: (items) => fmtDate(state.visible[items[0].dataIndex].date),
              label: (c) => usd2.format(pt(c).price),
              afterLabel: (c) => {
                const p = pt(c);
                const lines = [];
                if (p.change_pct !== null) lines.push(`${p.change_pct > 0 ? "+" : ""}${p.change_pct}% vs previous day`);
                if (p.signal) lines.push(SIGNALS[p.signal].name + (p.signal.startsWith("sustained") ? ` (${p.run_days} days)` : ""));
                if (p.news_count) lines.push(`${p.news_count} news item${p.news_count > 1 ? "s" : ""}`);
                return lines;
              },
            },
          },
        },
        onClick(evt, _els, chart) {
          const hits = chart.getElementsAtEventForMode(evt, "index", { intersect: false }, true);
          if (hits.length) selectDate(state.visible[hits[0].index].date);
        },
      },
      plugins: [selectionPlugin],
    });
  }

  // keyboard: left/right moves the selection
  function onChartKey(e) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    let i = state.visible.findIndex((p) => p.date === state.selected);
    i = i < 0 ? state.visible.length - 1 : i + (e.key === "ArrowLeft" ? -1 : 1);
    i = Math.max(0, Math.min(state.visible.length - 1, i));
    selectDate(state.visible[i].date);
  }

  // ---------- selected day ----------
  function selectDate(date) {
    state.selected = date;
    if (state.chart) state.chart.update("none");
    renderDay();
  }

  function signalText(p) {
    const s = SIGNALS[p.signal];
    if (!s) return "no peak or dip detected";
    return p.signal.startsWith("sustained")
      ? `${s.name} (price stayed within ${detection().tolerance}% for ${p.run_days} days)`
      : s.name;
  }

  function buildPrompt(p) {
    const change = p.change_pct === null ? "n/a" : `${p.change_pct > 0 ? "+" : ""}${p.change_pct}%`;
    return state.template
      .replaceAll("{date}", p.date)
      .replaceAll("{price}", p.price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
      .replaceAll("{change}", change)
      .replaceAll("{signal}", signalText(p));
  }

  async function renderDay({ keepPrompt = false } = {}) {
    const p = state.points.find((x) => x.date === state.selected);
    if (!p) return;

    $("#day-empty").hidden = true;
    $("#day-body").hidden = false;
    $("#day-title").textContent = fmtDate(p.date);

    const meta = $("#day-meta");
    meta.replaceChildren(h("span", { class: "price" }, usd2.format(p.price)));
    if (p.change_pct !== null) {
      meta.append(h("span", { class: p.change_pct >= 0 ? "up" : "down" },
        `${p.change_pct > 0 ? "+" : ""}${p.change_pct}% vs previous day`));
    }
    if (p.signal) {
      meta.append(h("span", { class: "tag " + (p.signal.endsWith("peak") ? "peak" : "dip") }, signalText(p)));
    }

    if (!keepPrompt) $("#prompt").value = buildPrompt(p);

    const list = $("#news-list");
    try {
      const { items } = await api(`/api/news?date=${p.date}`);
      if (state.selected !== p.date) return; // user clicked another day meanwhile
      list.replaceChildren();
      if (!items.length) list.append(h("li", { class: "none" }, "No articles saved for this day yet."));
      for (const n of items) {
        list.append(h("li", { class: "news-item" },
          h("a", { href: n.url, target: "_blank", rel: "noopener noreferrer" }, n.title),
          n.summary ? h("p", {}, n.summary) : "",
          h("button", { class: "link-btn", type: "button", onclick: () => deleteNews(n.id) }, "Delete"),
        ));
      }
    } catch (err) {
      toast(err.message);
    }
  }

  async function deleteNews(id) {
    try {
      await api(`/api/news/${id}`, { method: "DELETE" });
      await refreshData();
      toast("Article deleted");
    } catch (err) { toast(err.message); }
  }

  async function addNews(e) {
    e.preventDefault();
    try {
      await api("/api/news", {
        method: "POST",
        body: JSON.stringify({
          date: state.selected,
          title: $("#n-title").value,
          url: $("#n-url").value,
          summary: $("#n-summary").value,
        }),
      });
      e.target.reset();
      await refreshData();
      toast("Article added");
    } catch (err) { toast(err.message); }
  }

  async function importBulk() {
    const msg = $("#bulk-msg");
    msg.className = "small";
    // tolerate ```json fences that LLMs like to add
    const raw = $("#bulk-json").value.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim();
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { msg.className = "small error"; msg.textContent = "That is not valid JSON."; return; }

    const items = Array.isArray(parsed) ? parsed : parsed.items;
    try {
      const r = await api("/api/news/bulk", {
        method: "POST",
        body: JSON.stringify({ date: state.selected, items }),
      });
      msg.textContent = `Added ${r.added}, skipped ${r.skipped_duplicates} duplicate(s).` +
        (r.errors.length ? ` Problems: ${r.errors.join("; ")}` : "");
      if (r.added) $("#bulk-json").value = "";
      await refreshData();
    } catch (err) {
      msg.className = "small error";
      msg.textContent = err.message;
    }
  }

  // ---------- prompt ----------
  async function copyPrompt() {
    const text = $("#prompt").value;
    try { await navigator.clipboard.writeText(text); }
    catch { $("#prompt").select(); document.execCommand("copy"); }
    toast("Prompt copied");
  }

  function saveTemplate(value) {
    state.template = value;
    try { localStorage.setItem("btc.promptTemplate", value); } catch { /* storage unavailable */ }
  }

  // ---------- boot ----------
  async function init() {
    const cfg = await api("/api/config");
    state.defaultTemplate = cfg.prompt_template;
    let saved = null;
    try { saved = localStorage.getItem("btc.promptTemplate"); } catch { /* ignore */ }
    state.template = saved || state.defaultTemplate;
    $("#template").value = state.template;

    $("#d-window").value = cfg.detection.window;
    $("#d-tolerance").value = cfg.detection.tolerance;
    $("#d-sustain").value = cfg.detection.sustain;

    await loadPrices();
    if (state.points.length) setRangeDays(180);

    document.querySelectorAll(".ranges button").forEach((b) =>
      b.addEventListener("click", () => setRangeDays(b.dataset.days)));
    $("#from").addEventListener("change", (e) => { state.from = e.target.value || state.from; applyRange(); });
    $("#to").addEventListener("change", (e) => { state.to = e.target.value || state.to; applyRange(); });
    ["#d-window", "#d-tolerance", "#d-sustain"].forEach((s) => $(s).addEventListener("change", refreshData));

    $("#chart").addEventListener("keydown", onChartKey);
    $("#news-form").addEventListener("submit", addNews);
    $("#bulk-add").addEventListener("click", importBulk);
    $("#copy-prompt").addEventListener("click", copyPrompt);
    $("#reset-prompt").addEventListener("click", () => {
      const p = state.points.find((x) => x.date === state.selected);
      if (p) $("#prompt").value = buildPrompt(p);
    });
    $("#template").addEventListener("input", (e) => saveTemplate(e.target.value));
    $("#template").addEventListener("change", () => {
      const p = state.points.find((x) => x.date === state.selected);
      if (p) $("#prompt").value = buildPrompt(p);
    });
    $("#reset-template").addEventListener("click", () => {
      $("#template").value = state.defaultTemplate;
      saveTemplate(state.defaultTemplate);
      const p = state.points.find((x) => x.date === state.selected);
      if (p) $("#prompt").value = buildPrompt(p);
    });

    $("#refresh").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const r = await api("/api/refresh", { method: "POST" });
        toast(`Stored today's price: ${usd2.format(r.price)}`);
        await refreshData();
        if (state.points.length && !state.chart) setRangeDays(180);
      } catch (err) { toast(err.message); }
      btn.disabled = false;
    });
  }

  init().catch((err) => { $("#status").textContent = "Could not start: " + err.message; });
})();