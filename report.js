// Charts for the Philly Crime & Sports report.
//
// The numbers come from report-data.json, exported from the analysis by
// scripts/export_report_data.py. Charts are plain SVG, drawn at
// the width of their container and redrawn when it changes. Every chart has a
// hover tooltip, the same readout from the keyboard (focus the chart, then
// use the arrow keys), and a table view in the <details> below it.

const SVG = "http://www.w3.org/2000/svg";
const css = getComputedStyle(document.documentElement);
const reportStyle = getComputedStyle(document.querySelector(".report"));
// Read when each chart is drawn (computed styles are live), so the charts
// follow the site's light or dark mode; see onThemeChange below.
const COLOR = {
    get game() { return reportStyle.getPropertyValue("--report-game").trim() || "#009494"; },
    get weekend() { return reportStyle.getPropertyValue("--report-weekend").trim() || "#d55e00"; },
    get context() { return css.getPropertyValue("--color-text-secondary").trim() || "#64748b"; },
    get surface() { return css.getPropertyValue("--color-bg").trim() || "#ffffff"; },
    get ink() { return css.getPropertyValue("--color-text").trim() || "#1e293b"; },
    get axis() { return css.getPropertyValue("--color-label").trim() || "#475569"; }
};

// Calls back when the page switches between light and dark: the visitor's
// device setting changed, or they used the site header's toggle (which sets
// data-theme on <html>).
function onThemeChange(callback) {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", callback);
    new MutationObserver(callback).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}
// Density classes for the maps: one hue, light to dark (ColorBrewer Reds).
const RAMP = ["#fcbba1", "#fc9272", "#fb6a4a", "#ef3b2c", "#cb181d", "#99000d"];
const RAMP_BREAKS = [0.03, 0.1, 0.3, 1, 3]; // reports per day per hexagon

const fmt = new Intl.NumberFormat("en-US");
const fmt1 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmtR = n => (Math.abs(n) < 0.005 ? "0.00" : (n < 0 ? "−" : "+") + Math.abs(n).toFixed(2));
const dateFmt = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const parseDate = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));

// ---------------------------------------------------------------- helpers

function el(tag, attrs = {}, parent) {
    const node = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (parent) parent.append(node);
    return node;
}

function html(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (k === "class") node.className = v;
        else if (k === "style") node.style.cssText = v;
        else node.setAttribute(k, v);
    }
    for (const child of children) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    return node;
}

function linear([d0, d1], [r0, r1]) {
    const f = v => r0 + ((v - d0) / (d1 - d0)) * (r1 - r0);
    f.invert = p => d0 + ((p - r0) / (r1 - r0)) * (d1 - d0);
    return f;
}

function niceStep(span, count) {
    const raw = span / count;
    const pow = 10 ** Math.floor(Math.log10(raw));
    const m = raw / pow;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * pow;
}

function ticks(lo, hi, count) {
    const step = niceStep(hi - lo, count);
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toFixed(10));
    return out;
}

function svgFor(container, width, height, label) {
    container.replaceChildren();
    const svg = el("svg", { viewBox: `0 0 ${width} ${height}`, width, height, role: "img", "aria-label": label });
    container.append(svg);
    return svg;
}

function legend(items) {
    return html("div", { class: "chart-legend", "aria-hidden": "true" },
        ...items.map(({ label, color, bar }) => html("span", {}, html("i", { class: bar ? "key-bar" : "", style: `--key:${color}` }), label)));
}

function table(headers, rows, numeric = []) {
    const t = html("table");
    const head = html("tr", {}, ...headers.map((h, i) => html("th", { class: numeric.includes(i) ? "num" : "", scope: "col" }, h)));
    t.append(html("thead", {}, head));
    const body = html("tbody");
    for (const row of rows) body.append(html("tr", {}, ...row.map((c, i) => html("td", { class: numeric.includes(i) ? "num" : "" }, c))));
    t.append(body);
    return t;
}

// ---------------------------------------------------------------- tooltip

const tip = document.getElementById("chart-tip");
const live = document.getElementById("chart-live");

function showTip(content, x, y) {
    tip.replaceChildren(...content);
    tip.hidden = false;
    const { width, height } = tip.getBoundingClientRect();
    let left = x + 14;
    let top = y - height - 10;
    if (left + width > innerWidth - 8) left = x - width - 14;
    if (top < 8) top = y + 16;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.min(innerHeight - height - 8, top)}px`;
}
function hideTip() { tip.hidden = true; }

// Tooltip rows: the value leads, the label follows (dataviz interaction rules).
const tipValue = text => html("span", { class: "tip-value" }, text);
const tipLabel = text => html("span", { class: "tip-label" }, text);

// Hover and keyboard for one chart. `points` are [{x, y, ...}] in SVG
// coordinates; `find` maps a pointer position to a point index; `show`
// draws the highlight and returns the tooltip content.
function interact(container, svg, points, { find, show, clear, describe }) {
    let index = -1;
    container.tabIndex = 0;
    const toScreen = p => {
        const box = svg.getBoundingClientRect();
        const s = box.width / svg.viewBox.baseVal.width;
        return [box.left + p.x * s, box.top + p.y * s];
    };
    const select = (i, fromKeyboard) => {
        index = i;
        clear();
        if (i < 0) { hideTip(); return; }
        const content = show(points[i]);
        const [sx, sy] = toScreen(points[i]);
        showTip(content, sx, sy);
        if (fromKeyboard) live.textContent = describe(points[i]);
    };
    svg.addEventListener("pointermove", event => {
        const box = svg.getBoundingClientRect();
        const s = svg.viewBox.baseVal.width / box.width;
        select(find((event.clientX - box.left) * s, (event.clientY - box.top) * s), false);
    });
    svg.addEventListener("pointerleave", () => select(-1));
    container.addEventListener("keydown", event => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
        if (event.key === "Escape") { select(-1); return; }
        if (!step) return;
        event.preventDefault();
        const next = index < 0 ? (step > 0 ? 0 : points.length - 1) : Math.min(points.length - 1, Math.max(0, index + step));
        select(next, true);
    });
    container.addEventListener("blur", () => select(-1));
}

// Nearest point by x only (time series), from a sorted array.
function nearestX(points, x) {
    let lo = 0, hi = points.length - 1;
    while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (points[mid].x < x) lo = mid; else hi = mid;
    }
    return Math.abs(points[lo].x - x) <= Math.abs(points[hi].x - x) ? lo : hi;
}

// ---------------------------------------------------------------- charts

// Daily counts over time, one dot per day, coloured by series.
function timeScatter(container, width, { days, series, seriesOf, label, tipFor, keyboardPoints }) {
    const narrow = width < 600;
    const height = narrow ? 300 : 380;
    const m = { top: 10, right: 12, bottom: 28, left: 44 };
    const t0 = parseDate(days[0].date), t1 = parseDate(days[days.length - 1].date);
    const yMax = Math.max(...days.map(d => d.value));
    const yTicks = ticks(0, yMax, narrow ? 4 : 6);
    const yTop = Math.max(yMax, yTicks[yTicks.length - 1]);
    const x = linear([t0, t1], [m.left, width - m.right]);
    const y = linear([0, yTop], [height - m.bottom, m.top]);

    const wrap = html("div");
    wrap.append(legend(series.map(s => ({ label: s.label, color: s.color }))));
    const holder = html("div");
    wrap.append(holder);
    container.replaceChildren(wrap);
    const svg = svgFor(holder, width, height, label);

    const grid = el("g", { class: "grid" }, svg);
    const axis = el("g", { class: "axis" }, svg);
    for (const v of yTicks) {
        el("line", { x1: m.left, x2: width - m.right, y1: y(v), y2: y(v) }, grid);
        el("text", { x: m.left - 8, y: y(v) + 4, "text-anchor": "end" }, axis).textContent = fmt.format(v);
    }
    const firstYear = new Date(t0).getUTCFullYear() + 1, lastYear = new Date(t1).getUTCFullYear();
    for (let yr = firstYear; yr <= lastYear; yr++) {
        if (narrow && yr % 2) continue;
        const tx = x(Date.UTC(yr, 0, 1));
        el("line", { x1: tx, x2: tx, y1: height - m.bottom, y2: height - m.bottom + 5 }, axis);
        el("text", { x: tx, y: height - 8, "text-anchor": "middle" }, axis).textContent = yr;
    }
    el("line", { x1: m.left, x2: width - m.right, y1: height - m.bottom, y2: height - m.bottom }, axis);

    const points = days.map(d => ({ ...d, x: x(parseDate(d.date)), y: y(d.value) }));
    // Background series first, highlighted series on top with a surface ring.
    for (const s of series) {
        const g = el("g", { fill: s.color, "fill-opacity": s.opacity ?? 1 }, svg);
        if (s.ring) { g.setAttribute("stroke", COLOR.surface); g.setAttribute("stroke-width", 1); }
        for (const p of points) if (seriesOf(p) === s.key) el("circle", { cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: s.r }, g);
    }

    const cross = el("line", { class: "crosshair", y1: m.top, y2: height - m.bottom, visibility: "hidden" }, svg);
    const ring = el("circle", { class: "hover-ring", r: 6, visibility: "hidden" }, svg);
    const keyPoints = keyboardPoints ? points.filter(keyboardPoints) : points;
    interact(container, svg, keyPoints, {
        find: px => (px < m.left - 10 || px > width - m.right + 10 ? -1 : nearestX(keyPoints, px)),
        show(p) {
            cross.setAttribute("x1", p.x); cross.setAttribute("x2", p.x); cross.setAttribute("visibility", "visible");
            ring.setAttribute("cx", p.x); ring.setAttribute("cy", p.y); ring.setAttribute("visibility", "visible");
            return tipFor(p);
        },
        clear() { cross.setAttribute("visibility", "hidden"); ring.setAttribute("visibility", "hidden"); },
        describe: p => tipFor(p).map(n => n.textContent).join(". ")
    });
}

// Horizontal bars from zero, one row per category.
function barRows(container, width, { rows, domain, tickCount, label, colorOf, valueText, labelClass, directLabel, tipFor, legendItems }) {
    const narrow = width < 600;
    const labelW = narrow ? 0 : Math.min(300, width * 0.36);
    const rowH = narrow ? 40 : 26;
    const m = { top: 8, right: 56, bottom: 26, left: narrow ? 8 : labelW + 12 };
    const height = m.top + rows.length * rowH + m.bottom;
    const x = linear(domain, [m.left, width - m.right]);

    const wrap = html("div");
    if (legendItems) wrap.append(legend(legendItems));
    const holder = html("div");
    wrap.append(holder);
    container.replaceChildren(wrap);
    const svg = svgFor(holder, width, height, label);

    const grid = el("g", { class: "grid" }, svg);
    const axis = el("g", { class: "axis" }, svg);
    const hover = el("rect", { class: "hover-row", x: 0, width, height: rowH, visibility: "hidden" }, svg);
    for (const v of ticks(domain[0], domain[1], tickCount)) {
        el("line", { x1: x(v), x2: x(v), y1: m.top, y2: height - m.bottom }, grid);
        el("text", { x: x(v), y: height - 8, "text-anchor": "middle" }, axis).textContent = valueText(v, true);
    }
    const zero = Math.max(domain[0], 0);
    el("line", { class: "zero-line", x1: x(zero), x2: x(zero), y1: m.top, y2: height - m.bottom }, svg);

    const barH = narrow ? 12 : 14;
    const points = rows.map((row, i) => {
        const top = m.top + i * rowH;
        const barY = narrow ? top + rowH - barH - 6 : top + (rowH - barH) / 2;
        const x0 = x(zero), x1 = x(row.value);
        const left = Math.min(x0, x1), w = Math.max(1, Math.abs(x1 - x0));
        // Square at the baseline, 4px rounded at the data end.
        const r = Math.min(4, w / 2, barH / 2);
        const right = row.value >= zero;
        const path = right
            ? `M${left},${barY} h${w - r} a${r},${r} 0 0 1 ${r},${r} v${barH - 2 * r} a${r},${r} 0 0 1 ${-r},${r} h${-(w - r)} z`
            : `M${left + w},${barY} h${-(w - r)} a${r},${r} 0 0 0 ${-r},${r} v${barH - 2 * r} a${r},${r} 0 0 0 ${r},${r} h${w - r} z`;
        el("path", { d: path, fill: colorOf(row) }, svg);
        const text = el("text", narrow
            ? { x: 8, y: top + 13, class: `row-label ${labelClass?.(row) ?? ""}` }
            : { x: m.left - 12, y: top + rowH / 2 + 4, "text-anchor": "end", class: `row-label ${labelClass?.(row) ?? ""}` }, svg);
        text.textContent = row.label;
        if (directLabel?.(row)) {
            el("text", {
                x: right ? left + w + 6 : left - 6, y: barY + barH / 2 + 4,
                "text-anchor": right ? "start" : "end", class: "value-label"
            }, svg).textContent = valueText(row.value);
        }
        return { ...row, x: right ? left + w : left, y: barY + barH / 2, top };
    });

    interact(container, svg, points, {
        find: (px, py) => {
            const i = Math.floor((py - m.top) / rowH);
            return i >= 0 && i < points.length ? i : -1;
        },
        show(p) { hover.setAttribute("y", p.top); hover.setAttribute("visibility", "visible"); return tipFor(p); },
        clear() { hover.setAttribute("visibility", "hidden"); },
        describe: p => tipFor(p).map(n => n.textContent).join(". ")
    });
}

// Box plots in small multiples that share one x scale.
function boxPanels(container, width, { panels, label }) {
    const narrow = width < 600;
    // Wide enough for every whisker and outlier, on round numbers.
    const values = panels.flatMap(p => p.rows.flatMap(r => [r.lo, r.hi, ...r.outliers]));
    const step = niceStep(Math.max(...values) - Math.min(...values), 8);
    const domain = [Math.floor(Math.min(...values) / step) * step, Math.ceil(Math.max(...values) / step) * step];
    const labelW = narrow ? 76 : 96;
    const rowH = 34, titleH = 26, gap = 18;
    const m = { top: 4, right: 16, bottom: 26, left: labelW + 12 };
    const rowsTotal = panels.reduce((n, p) => n + p.rows.length, 0);
    const height = m.top + panels.length * (titleH + gap) + rowsTotal * rowH + m.bottom - gap;
    const x = linear(domain, [m.left, width - m.right]);
    const svg = svgFor(container, width, height, label);

    const grid = el("g", { class: "grid" }, svg);
    const axis = el("g", { class: "axis" }, svg);
    for (const v of ticks(domain[0], domain[1], narrow ? 4 : 8)) {
        el("line", { x1: x(v), x2: x(v), y1: m.top + titleH, y2: height - m.bottom }, grid);
        el("text", { x: x(v), y: height - 8, "text-anchor": "middle" }, axis).textContent = fmt.format(v);
    }
    const hover = el("rect", { class: "hover-row", x: 0, width, height: rowH, visibility: "hidden" }, svg);
    svg.insertBefore(hover, grid);

    const points = [];
    let top = m.top;
    for (const panel of panels) {
        el("text", { x: 0, y: top + 16, class: "panel-title" }, svg).textContent = panel.title;
        top += titleH;
        for (const row of panel.rows) {
            const cy = top + rowH / 2;
            const bh = 16;
            el("text", { x: m.left - 12, y: cy + 4, "text-anchor": "end", class: "row-label" }, svg).textContent = row.label;
            const g = el("g", { stroke: COLOR.axis, "stroke-width": 1 }, svg);
            el("line", { x1: x(row.lo), x2: x(row.q1), y1: cy, y2: cy }, g);
            el("line", { x1: x(row.q3), x2: x(row.hi), y1: cy, y2: cy }, g);
            el("line", { x1: x(row.lo), x2: x(row.lo), y1: cy - 5, y2: cy + 5 }, g);
            el("line", { x1: x(row.hi), x2: x(row.hi), y1: cy - 5, y2: cy + 5 }, g);
            el("rect", {
                x: x(row.q1), y: cy - bh / 2, width: Math.max(1, x(row.q3) - x(row.q1)), height: bh, rx: 2,
                fill: COLOR.game, "fill-opacity": 0.22, stroke: COLOR.game, "stroke-width": 1.5
            }, svg);
            el("line", { x1: x(row.median), x2: x(row.median), y1: cy - bh / 2, y2: cy + bh / 2, stroke: COLOR.game, "stroke-width": 3 }, svg);
            const og = el("g", { fill: "none", stroke: COLOR.context, "stroke-width": 1 }, svg);
            for (const o of row.outliers) el("circle", { cx: x(o), cy, r: 2.5 }, og);
            points.push({ ...row, panel: panel.title, x: x(row.median), y: cy - bh / 2, top });
            top += rowH;
        }
        top += gap;
    }

    const tipFor = p => [
        tipValue(`Median ${fmt.format(Math.round(p.median))} reports`),
        tipLabel(`${p.panel}: ${p.label}`),
        tipLabel(`Middle half ${fmt.format(Math.round(p.q1))}–${fmt.format(Math.round(p.q3))} · ${fmt.format(p.n)} days`)
    ];
    interact(container, svg, points, {
        find: (px, py) => points.findIndex(p => py >= p.top && py < p.top + rowH),
        show(p) { hover.setAttribute("y", p.top); hover.setAttribute("visibility", "visible"); return tipFor(p); },
        clear() { hover.setAttribute("visibility", "hidden"); },
        describe: p => tipFor(p).map(n => n.textContent).join(". ")
    });
}

// Two hexbin density maps side by side, on one colour scale.
function hexMaps(container, width, map) {
    const narrow = width < 700;
    const gapX = 32;
    const panelW = narrow ? width : (width - gapX) / 2;
    const SQ3 = Math.sqrt(3);
    // Axial hex (q, r) to map units (x east, y north), in hexagon sizes.
    const unit = ([q, r]) => [SQ3 * (q + r / 2), 1.5 * r];
    const all = [...map.all, ...map.home].map(unit);
    const minX = Math.min(...all.map(p => p[0])) - 1, maxX = Math.max(...all.map(p => p[0])) + 1;
    const minY = Math.min(...all.map(p => p[1])) - 1, maxY = Math.max(...all.map(p => p[1])) + 1;
    const titleH = 24;
    // Fit the width, but keep each map no taller than 520px.
    const s = Math.min((panelW - 8) / (maxX - minX), 520 / (maxY - minY));
    const panelH = titleH + (maxY - minY) * s;
    const height = narrow ? panelH * 2 + 24 : panelH;

    const classOf = v => RAMP_BREAKS.findIndex(b => v < b) === -1 ? RAMP.length - 1 : RAMP_BREAKS.findIndex(b => v < b);
    const wrap = html("div");
    const leg = html("div", { class: "chart-legend", "aria-hidden": "true" },
        html("span", {}, "Reports per day per hexagon"),
        html("span", { class: "ramp" }, ...RAMP.map(c => html("i", { style: `--key:${c}` }))),
        html("span", { class: "ramp-labels" }, "0.03 → 3 or more"),
        html("span", {}, html("i", { style: `--key:transparent; border: 2px solid ${COLOR.game}` }), "Lincoln Financial Field, half-mile ring"));
    wrap.append(leg);
    const holder = html("div");
    wrap.append(holder);
    container.replaceChildren(wrap);
    const svg = svgFor(holder, width, height,
        `Two maps of Philadelphia. Crime is concentrated in a few areas; on home game days a hotspot appears at Lincoln Financial Field, which is otherwise quiet: ${map.near.homeGame} reports a day within half a mile, against ${map.near.otherDays} on other days.`);

    // Hexagon outline, pointy-top, slightly inset for a surface gap.
    const R = s * 0.96;
    const hexPath = (cx, cy) => {
        let d = "";
        for (let i = 0; i < 6; i++) {
            const a = Math.PI / 180 * (60 * i - 30);
            d += `${i ? "L" : "M"}${(cx + R * Math.cos(a)).toFixed(1)},${(cy + R * Math.sin(a)).toFixed(1)}`;
        }
        return d + "Z";
    };

    const points = [];
    const panels = [
        { title: `Every day (${fmt.format(map.allDays)})`, bins: map.all },
        { title: `Eagles home game days (${map.homeDays})`, bins: map.home }
    ];
    const kmPerUnit = map.hex * 111;
    panels.forEach((panel, i) => {
        const ox = narrow ? 0 : i * (panelW + gapX);
        const oy = narrow ? i * (panelH + 24) : 0;
        const g = el("g", { transform: `translate(${ox},${oy})` }, svg);
        // Centre the map in its panel when the height cap makes it narrower.
        const left = Math.max(4, (panelW - (maxX - minX) * s) / 2);
        el("text", { x: left, y: 16, class: "panel-title" }, g).textContent = panel.title;
        const px = ux => left + (ux - minX) * s;
        const py = uy => titleH + (maxY - uy) * s;
        // One path per colour class keeps the SVG small.
        const byClass = RAMP.map(() => []);
        for (const b of panel.bins) {
            const [ux, uy] = unit(b);
            const cx = px(ux), cy = py(uy);
            byClass[classOf(b[2])].push(hexPath(cx, cy));
            const distMi = Math.hypot(ux, uy) * kmPerUnit / 1.609;
            points.push({ x: ox + cx, y: oy + cy, value: b[2], panel: panel.title, distMi });
        }
        byClass.forEach((paths, c) => { if (paths.length) el("path", { d: paths.join(""), fill: RAMP[c] }, g); });
        // Stadium: the origin of the hex grid. Half-mile ring.
        const sx = px(0), sy = py(0);
        const ringR = (0.5 * 1.609 / kmPerUnit) * s;
        el("circle", { cx: sx, cy: sy, r: ringR, fill: "none", stroke: COLOR.surface, "stroke-width": 4 }, g);
        el("circle", { cx: sx, cy: sy, r: ringR, fill: "none", stroke: COLOR.game, "stroke-width": 2 }, g);
        el("text", { x: sx + ringR + 6, y: sy + 4, class: "map-label" }, g).textContent = "Lincoln Financial Field";
    });
    const ring = el("path", { class: "hover-ring", visibility: "hidden" }, svg);

    // Keyboard order: busiest first, so arrow keys step through the hotspots.
    const ordered = [...points].sort((a, b) => b.value - a.value);
    interact(container, svg, ordered, {
        find(px, py) {
            let best = -1, bestD = (s * 1.2) ** 2;
            ordered.forEach((p, i) => {
                const d = (p.x - px) ** 2 + (p.y - py) ** 2;
                if (d < bestD) { bestD = d; best = i; }
            });
            return best;
        },
        show(p) {
            ring.setAttribute("d", hexPath(p.x, p.y)); ring.setAttribute("visibility", "visible");
            return [tipValue(`${fmt1.format(p.value)} reports a day`), tipLabel(p.panel), tipLabel(`${fmt1.format(p.distMi)} miles from the stadium`)];
        },
        clear() { ring.setAttribute("visibility", "hidden"); },
        describe: p => `${fmt1.format(p.value)} reports a day, ${p.panel}, ${fmt1.format(p.distMi)} miles from the stadium`
    });
}

// ---------------------------------------------------------------- page

function gameText(g) {
    const score = `${g.won ? "Won" : "Lost"} ${g.us}–${g.them}`;
    return `${g.home ? "vs." : "at"} ${g.opp}: ${score}${g.playoff ? " (playoffs)" : ""}`;
}

function render(data) {
    // Headline numbers.
    const set = (key, text) => document.querySelectorAll(`[data-stat="${key}"]`).forEach(n => { n.textContent = text; });
    set("incidents", `${(data.incidents / 1e6).toFixed(2)} million`);
    set("games", fmt.format(data.games));
    set("days", fmt.format(data.days));
    set("r", fmtR(data.gameDay.r).replace("+", ""));
    set("fraud-weekend", fmtR(data.fraud.rWeekend).replace("+", ""));
    set("fraud-game", fmtR(data.fraud.rGame).replace("+", ""));
    set("near-home", fmt1.format(data.map.near.homeGame));
    set("near-other", fmt1.format(data.map.near.otherDays));

    const days = data.daily.map(([date, value, game]) => ({ date, value, game }));
    const fraudDays = data.fraud.days.map(([date, value, weekend]) => ({ date, value, weekend }));
    const types = data.types.map(t => ({ ...t, label: t.type, value: t.r }));
    const alcohol = new Set(["Driving under the influence", "Public drunkenness", "Disorderly conduct"]);
    const f = data.fraud.mean;
    const fraudRows = [
        { label: "Weekdays", value: f.weekday, weekend: false },
        { label: "Weekends", value: f.weekend, weekend: true },
        { label: "Season Sundays, no game", value: f.sundayNoGame, weekend: true, n: data.fraud.sundays.noGame },
        { label: "Season Sundays, game", value: f.sundayGame, weekend: true, n: data.fraud.sundays.game }
    ];

    const charts = {
        daily: (c, w) => timeScatter(c, w, {
            days,
            series: [
                { key: "none", label: "No game", color: COLOR.context, r: 1.6, opacity: 0.35 },
                { key: "game", label: "Eagles played", color: COLOR.game, r: 3.5, ring: true }
            ],
            seriesOf: d => (d.game ? "game" : "none"),
            label: `Crime reports per day in Philadelphia, 2016 to 2025. Game days average ${data.gameDay.meanGame} reports, other days ${data.gameDay.meanNoGame}. Every season, reports fall from September through the winter.`,
            tipFor: d => [
                tipValue(`${fmt.format(d.value)} crime reports`),
                tipLabel(dateFmt.format(parseDate(d.date))),
                ...(d.game ? [html("span", { class: "tip-row" }, html("i", { class: "tip-key", style: `--key:${COLOR.game}` }), gameText(d.game)),
                    tipLabel(`${d.game.time} kickoff, ${d.game.kickoff}`)] : [])
            ],
            // Keyboard steps through game days; 3,336 stops would be too many.
            keyboardPoints: d => d.game
        }),
        types: (c, w) => barRows(c, w, {
            rows: types,
            domain: [-0.25, 0.1],
            tickCount: 6,
            label: "Correlation with game days for 27 crime types. Fraud is the most negative at −0.22, then narcotics at −0.17; alcohol-related offenses are all near zero.",
            colorOf: row => (row.label === "Fraud" ? COLOR.game : COLOR.context),
            valueText: (v, tick) => (tick ? (v === 0 ? "0" : fmtR(v)) : fmtR(v)),
            labelClass: row => (alcohol.has(row.label) ? "is-alcohol" : ""),
            directLabel: row => row === types[0] || row === types[types.length - 1] || alcohol.has(row.label),
            tipFor: row => [
                tipValue(`r = ${fmtR(row.r)}`),
                tipLabel(row.label),
                tipLabel(`${fmt1.format(row.perDay)} reports a day · ${row.p < 0.001 ? "p < 0.001" : `p = ${row.p.toFixed(3)}`}`)
            ]
        }),
        fraud: (c, w) => timeScatter(c, w, {
            days: fraudDays,
            series: [
                { key: "weekday", label: "Weekday", color: COLOR.context, r: 1.6, opacity: 0.4 },
                { key: "weekend", label: "Weekend", color: COLOR.weekend, r: 2.2, opacity: 0.8 }
            ],
            seriesOf: d => (d.weekend ? "weekend" : "weekday"),
            label: `Fraud reports per day. Weekends average ${f.weekend} reports, weekdays ${f.weekday}.`,
            tipFor: d => [
                tipValue(`${fmt.format(d.value)} fraud reports`),
                tipLabel(dateFmt.format(parseDate(d.date)))
            ],
            keyboardPoints: d => d.weekend && new Date(parseDate(d.date)).getUTCDay() === 0
        }),
        "fraud-means": (c, w) => barRows(c, w, {
            rows: fraudRows,
            domain: [0, 35],
            tickCount: 7,
            label: `Average fraud reports per day: weekdays ${f.weekday}, weekends ${f.weekend}, football-season Sundays without a game ${f.sundayNoGame}, with a game ${f.sundayGame}.`,
            colorOf: row => (row.weekend ? COLOR.weekend : COLOR.context),
            valueText: v => fmt1.format(v).replace(/\.0$/, ""),
            directLabel: () => true,
            tipFor: row => [tipValue(`${fmt1.format(row.value)} fraud reports a day`), tipLabel(row.label + (row.n ? ` (${row.n} days)` : ""))],
            legendItems: [{ label: "Weekday", color: COLOR.context, bar: true }, { label: "Weekend", color: COLOR.weekend, bar: true }]
        }),
        boxes: (c, w) => boxPanels(c, w, {
            label: "Box plots of crime reports per day. Wins and losses have similar medians. Prime-time games have a higher median, as do Mondays and Thursdays compared with Sundays.",
            panels: [
                { title: "Game result", rows: data.boxes.result },
                { title: "Kickoff time", rows: data.boxes.time },
                { title: "All days, by weekday", rows: data.boxes.weekday }
            ]
        }),
        maps: (c, w) => hexMaps(c, w, data.map)
    };

    // Table views.
    const tables = {
        daily: () => table(["Date", "Game", "Kickoff", "Reports"],
            days.filter(d => d.game).map(d => [dateFmt.format(parseDate(d.date)), gameText(d.game), d.game.time, fmt.format(d.value)]), [3]),
        types: () => table(["Crime type", "Correlation (r)", "p-value", "Reports a day"],
            types.map(t => [t.label, fmtR(t.r), t.p < 0.001 ? "< 0.001" : t.p.toFixed(3), fmt1.format(t.perDay)]), [1, 2, 3]),
        fraud: () => table(["Days", "Fraud reports a day"],
            [...fraudRows.map(r => [r.label + (r.n ? ` (${r.n} days)` : ""), fmt1.format(r.value)]),
                ["Correlation with weekends (r)", fmtR(data.fraud.rWeekend)],
                ["Correlation with game days (r)", fmtR(data.fraud.rGame)]], [1]),
        boxes: () => table(["Group", "Days", "Q1", "Median", "Q3", "Mean"],
            Object.values(data.boxes).flat().map(b => [b.label, fmt.format(b.n), fmt1.format(b.q1), fmt1.format(b.median), fmt1.format(b.q3), fmt1.format(b.mean)]), [1, 2, 3, 4, 5]),
        maps: () => table(["Within half a mile of Lincoln Financial Field", "Reports a day"],
            [[`Eagles home game days (${data.map.homeDays})`, fmt1.format(data.map.near.homeGame)],
                ["All other days", fmt1.format(data.map.near.otherDays)]], [1])
    };
    for (const [key, make] of Object.entries(tables)) {
        document.querySelector(`[data-table="${key}"]`)?.replaceChildren(make());
    }

    // Draw each chart at its container's width, and again when that changes
    // or the page switches between light and dark.
    const redraws = [];
    for (const container of document.querySelectorAll("[data-chart]")) {
        const draw = charts[container.dataset.chart];
        let lastWidth = 0;
        new ResizeObserver(([entry]) => {
            const width = Math.floor(entry.contentRect.width);
            if (width && width !== lastWidth) {
                lastWidth = width;
                hideTip();
                draw(container, width);
            }
        }).observe(container);
        redraws.push(() => lastWidth && draw(container, lastWidth));
    }
    onThemeChange(() => {
        hideTip();
        redraws.forEach(redraw => redraw());
    });
}

fetch(new URL("report-data.json", import.meta.url))
    .then(r => r.json())
    .then(render)
    .catch(() => {
        for (const c of document.querySelectorAll("[data-chart]")) {
            c.replaceChildren(html("p", { class: "note" }, "The chart couldn't be loaded."));
        }
    });
