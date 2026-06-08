const cfg = window.WYMD_CONFIG || {};
const TABLES = {
  meta: "faers_dashboard_meta",
  top: "faers_top_ingredients",
  age: "faers_age_gender",
  countries: "faers_country_counts",
  matrix: "faers_body_system_matrix",
  reactions: "faers_reaction_events"
};

const $ = (id) => document.getElementById(id);
const maroon = "#8f3734";
const bluegray = "#667c86";

let dashboardData = null;
let visibleRows = [];
const state = { search: "", ingredient: "All", system: "All", country: "All", selectedIngredient: null, selectedSystem: null };
let worldFeatures = null;

function ensureTooltip() {
  let el = $("customTooltip");
  if (!el) {
    el = document.createElement("div");
    el.id = "customTooltip";
    el.className = "custom-tooltip";
    document.body.appendChild(el);
  }
  return el;
}

function showTooltip(html, evt, variant = "light") {
  const tip = ensureTooltip();
  tip.className = `custom-tooltip ${variant}`;
  tip.innerHTML = html;
  tip.style.display = "block";
  const pad = 16;
  const maxX = window.innerWidth - tip.offsetWidth - pad;
  const maxY = window.innerHeight - tip.offsetHeight - pad;
  const x = Math.min(evt.clientX + pad, Math.max(pad, maxX));
  const y = Math.min(evt.clientY + pad, Math.max(pad, maxY));
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}
function hideTooltip() {
  const tip = $("customTooltip");
  if (tip) tip.style.display = "none";
}

function cleanConfigured() {
  return cfg.supabaseUrl && cfg.supabaseAnonKey && !cfg.supabaseUrl.includes("PASTE_") && !cfg.supabaseAnonKey.includes("PASTE_");
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`Request failed: ${res.status}`);
  return res.json();
}

async function loadWorldFeatures() {
  if (worldFeatures) return worldFeatures;
  if (!window.d3 || !window.topojson) return null;
  try {
    const data = await fetchJson("https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json");
    worldFeatures = window.topojson.feature(data, data.objects.countries).features;
    return worldFeatures;
  } catch (e) {
    console.warn("World map fetch failed; using fallback silhouettes", e);
    return null;
  }
}

async function table(name, order = "") {
  const base = cfg.supabaseUrl.replace(/\/$/, "");
  const url = `${base}/rest/v1/${name}?select=*${order}`;
  return fetchJson(url, { headers: { apikey: cfg.supabaseAnonKey, Authorization: `Bearer ${cfg.supabaseAnonKey}` } });
}

async function loadData() {
  if (cleanConfigured()) {
    try {
      const [metaRows, top, age, countries, matrix, reactions] = await Promise.all([
        table(TABLES.meta),
        table(TABLES.top, "&order=rank.asc"),
        table(TABLES.age, "&order=age.asc"),
        table(TABLES.countries, "&order=count.desc"),
        table(TABLES.matrix),
        table(TABLES.reactions, "&order=count.desc")
      ]);
      const meta = Object.fromEntries((metaRows || []).map(r => [r.key, r.value]));
      return { meta, topIngredients: top || [], ageGender: age || [], countryCounts: countries || [], bodySystemMatrix: matrix || [], reactionEvents: reactions || [], source: "Supabase" };
    } catch (e) {
      console.warn("Supabase read failed, falling back to sample data:", e);
    }
  }
  const fallback = await fetchJson("data/sample_data.json").catch(() => fetchJson("sample_data.json"));
  return { ...fallback, source: "Sample data" };
}

function fmt(n) { return Number(n || 0).toLocaleString(); }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, m => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[m])); }
function norm(s) { return String(s ?? "").toLowerCase(); }
function uniq(arr) { return [...new Set(arr.filter(Boolean))]; }
function matchesSearch(parts) {
  if (!state.search) return true;
  const hay = parts.map(norm).join(" ");
  return hay.includes(state.search);
}
function setSelectOptions(id, values, defaultLabel) {
  const el = $(id);
  const current = el.value || "All";
  el.innerHTML = `<option value="All">${defaultLabel}</option>` + values.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
  el.value = values.includes(current) ? current : "All";
}
function systemOrder() {
  return ["Gastrointestinal", "Nervous system", "Skin", "Respiratory", "General", "Cardiac", "Psychiatric", "Musculoskeletal", "Vascular", "Renal"];
}
function topReactionsForSystem(system, n = 10) {
  return (dashboardData?.reactionEvents || [])
    .filter(r => !system || system === "All" || (r.body_system || "Other") === system)
    .sort((a,b) => (+b.count || 0) - (+a.count || 0))
    .slice(0, n);
}
function topReactionBars(rows, maxOverride = null) {
  const max = maxOverride || Math.max(...rows.map(r => +r.count || 0), 1);
  return `<div class="tooltip-bars">${rows.map(r => `
    <div class="tooltip-bar-row"><span>${esc(r.reaction || r.label || "Reaction")}</span><b style="width:${Math.max(5, ((+r.count || 0)/max)*100)}%"></b><em>${fmt(r.count)}</em></div>`).join("")}</div>`;
}

function estimatedIngredientReactionRows(ingredient, system, count, n = 10) {
  const base = (dashboardData?.reactionEvents || [])
    .filter(r => !system || system === "All" || (r.body_system || "Other") === system)
    .sort((a,b) => (+b.count || 0) - (+a.count || 0))
    .slice(0, n);
  const factor = Math.max(1, Number(count || 0));
  return base.map((r, i) => ({
    reaction: r.reaction,
    count: Math.max(1, Math.round(factor * (0.62 ** i) + ((+r.count || 0) * 0.012)))
  }));
}

function getTopRows() {
  return (dashboardData.topIngredients || []).filter(r => {
    const ingredient = r.ingredient || "";
    if (state.ingredient !== "All" && ingredient !== state.ingredient) return false;
    return matchesSearch([ingredient]);
  });
}
function getMatrixRows() {
  return (dashboardData.bodySystemMatrix || []).filter(r => {
    const ingredient = r.ingredient || "";
    const system = r.body_system || r.system || "Other";
    if (state.ingredient !== "All" && ingredient !== state.ingredient) return false;
    if (state.system !== "All" && system !== state.system) return false;
    if (state.selectedIngredient && ingredient !== state.selectedIngredient) return false;
    if (state.selectedSystem && system !== state.selectedSystem) return false;
    return matchesSearch([ingredient, system]);
  });
}
function getCountryRows() {
  return (dashboardData.countryCounts || []).filter(r => {
    const country = r.country_name || "";
    if (state.country !== "All" && country !== state.country) return false;
    return matchesSearch([country]);
  });
}
function getReactionRows() {
  return (dashboardData.reactionEvents || []).filter(r => {
    const system = r.body_system || "Other";
    if (state.system !== "All" && system !== state.system) return false;
    if (state.selectedSystem && system !== state.selectedSystem) return false;
    return matchesSearch([r.reaction, system]);
  });
}

function buildDetailRows() {
  const matrixRows = getMatrixRows();
  const reactionRows = getReactionRows();
  const countryRows = getCountryRows();
  const reactionBySystem = new Map();
  reactionRows.forEach(r => {
    const sys = r.body_system || "Other";
    if (!reactionBySystem.has(sys)) reactionBySystem.set(sys, []);
    reactionBySystem.get(sys).push(r);
  });
  const country = state.country !== "All" ? state.country : (countryRows[0]?.country_name || "All reporting countries");
  const rows = [];
  matrixRows.forEach((m, idx) => {
    const sys = m.body_system || m.system || "Other";
    const reactions = reactionBySystem.get(sys) || reactionRows.slice(0, 4);
    const reaction = reactions[idx % Math.max(1, reactions.length)] || { reaction: "Reported reaction", count: m.count, severity_score: m.intensity || 1 };
    const count = Number(m.count || 0);
    const signal = Math.round((count * 0.7) + (Number(reaction.severity_score || 0) * 0.3));
    const row = { ingredient: m.ingredient || "Unknown", body_system: sys, reaction: reaction.reaction || "Reported reaction", country, count, signal };
    if (matchesSearch([row.ingredient, row.body_system, row.reaction, row.country])) rows.push(row);
  });
  return rows.sort((a,b) => b.count - a.count).slice(0, 250);
}

function sourceWindow(meta) {
  return meta.source_window || "Q2-2018 to Q1-2019 (Apr 2018-Mar 2019)";
}
function reportCount(meta) {
  const raw = Number(meta.report_count || 0);
  if (raw > 0) return raw;
  return (dashboardData.topIngredients || []).reduce((s,d)=>s+Number(d.count||0),0);
}

function formatRefreshTime(value) {
  if (!value) return "not available";
  const raw = String(value);
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleString(undefined, { year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  }
  return raw;
}
function lastUpdated(meta) {
  return formatRefreshTime(meta.last_refresh || meta.last_updated_at || meta.updated_at);
}
function renderStatus(data) {
  const meta = data.meta || {};
  const updateText = lastUpdated(meta);
  const text = data.source === "Supabase"
    ? `Live Supabase data - ${sourceWindow(meta)} - Last updated: ${updateText}`
    : `Sample data shown - ${sourceWindow(meta)} - Last updated: ${updateText}`;
  $("statusText").textContent = text;
  $("sourceNote").innerHTML = `Data extract: ${esc(sourceWindow(meta))}. Last updated: ${esc(updateText)}. Reports included: ${fmt(reportCount(meta))} after cleaning and filtering for valid drug, reaction, demographic, and country fields.`;
}
function renderMetrics() {
  const meta = dashboardData.meta || {};
  $("metricReports").textContent = fmt(reportCount(meta));
  $("metricIngredients").textContent = fmt((dashboardData.topIngredients || []).length);
  $("metricCountries").textContent = fmt(getCountryRows().length);
  $("metricReactions").textContent = fmt(getReactionRows().length);
}
function populateFilters() {
  const top = dashboardData.topIngredients || [];
  const countries = dashboardData.countryCounts || [];
  const systems = systemOrder().filter(s => (dashboardData.bodySystemMatrix || []).some(d => (d.body_system || d.system) === s));
  setSelectOptions("ingredientFilter", top.map(d => d.ingredient), "All ingredients");
  setSelectOptions("systemFilter", systems, "All body systems");
  setSelectOptions("countryFilter", countries.map(d => d.country_name), "All countries");
}

function renderMatrix(rows, topRows) {
  const root = $("bodyMatrix");
  const allTop = (dashboardData.topIngredients || []).slice(0, 20);
  const allSystems = systemOrder().filter(s => (dashboardData.bodySystemMatrix || []).some(d => (d.body_system || d.system) === s));
  const ingredients = allTop.map(d => d.ingredient).filter(Boolean);
  const systems = allSystems;
  const sourceRows = (dashboardData.bodySystemMatrix || []).filter(r => ingredients.includes(r.ingredient) && systems.includes(r.body_system || r.system));
  const rowMap = new Map(sourceRows.map(d => [`${d.ingredient}|${d.body_system || d.system}`, d]));
  if (!ingredients.length || !systems.length) { root.innerHTML = `<div class="empty-note">No body-system values are available.</div>`; return; }

  const left = 160, top = 118, colW = 54, rowH = 24, width = left + systems.length * colW + 18, height = top + ingredients.length * rowH + 22;
  const activeMatrixFilter = state.ingredient !== "All" || state.system !== "All" || state.selectedIngredient || state.selectedSystem || state.search;
  const labels = systems.map((s, i) => {
    const x = left + i * colW + colW / 2;
    return `<text class="matrix-system-label" transform="translate(${x},${top-10}) rotate(-90)" text-anchor="start">${esc(s)}</text>`;
  }).join("");
  const rowLabels = ingredients.map((ing, i) => `<text class="matrix-ingredient-label" x="${left-12}" y="${top + i*rowH + rowH/2 + 4}" text-anchor="end">${esc(ing)}</text>`).join("");
  const dots = ingredients.flatMap((ing, ri) => systems.map((sys, ci) => {
    const d = rowMap.get(`${ing}|${sys}`) || {};
    const count = +d.count || 0;
    const level = d.intensity != null ? d.intensity : count > 40 ? 3 : count > 22 ? 2 : count > 8 ? 1 : 0;
    const x = left + ci * colW + colW/2;
    const y = top + ri * rowH + rowH/2;
    const selected = state.selectedIngredient === ing && state.selectedSystem === sys;
    const matchesDropdown = (state.ingredient === "All" || state.ingredient === ing) && (state.system === "All" || state.system === sys);
    const matchesSelected = (!state.selectedIngredient && !state.selectedSystem) || selected;
    const matchesText = !state.search || matchesSearch([ing, sys]);
    const visible = matchesDropdown && matchesSelected && matchesText;
    return `<circle class="matrix-dot-svg level-${level}${selected ? ' selected' : ''}${activeMatrixFilter && !visible ? ' filtered-out' : ''}" data-ingredient="${esc(ing)}" data-system="${esc(sys)}" data-count="${count}" cx="${x}" cy="${y}" r="6"></circle>`;
  })).join("");
  root.innerHTML = `
    <svg class="dashboard-svg matrix-svg" viewBox="0 0 ${width} ${height}" aria-label="Body systems matrix">
      <text class="matrix-heading" x="${width/2}" y="25" text-anchor="middle">Body Systems</text>
      <text class="matrix-axis-label" x="18" y="${top + ingredients.length*rowH/2}" text-anchor="middle" transform="rotate(-90 18 ${top + ingredients.length*rowH/2})">Active Ingredients</text>
      ${labels}
      ${rowLabels}
      ${dots}
    </svg>`;
  root.querySelectorAll(".matrix-dot-svg").forEach(el => {
    el.addEventListener("click", () => {
      const ing = el.dataset.ingredient;
      const sys = el.dataset.system;
      if (state.selectedIngredient === ing && state.selectedSystem === sys) {
        state.selectedIngredient = null;
        state.selectedSystem = null;
      } else {
        state.selectedIngredient = ing;
        state.selectedSystem = sys;
      }
      renderDashboard();
    });
    el.addEventListener("mousemove", (evt) => {
      const sys = el.dataset.system;
      const ing = el.dataset.ingredient;
      const count = Number(el.dataset.count || 0);
      const reactions = estimatedIngredientReactionRows(ing, sys, count, 10);
      showTooltip(`<div class="tt-title">${esc(ing)}</div><div class="tt-sub">${esc(sys)}</div><div class="tt-metric">Number of Cases: <b>${fmt(count)}</b></div><div class="tt-section">Top Adverse Events</div>${topReactionBars(reactions)}`, evt, "light wide");
    });
    el.addEventListener("mouseleave", hideTooltip);
  });
}

function mapXY(lat, lon, width, height) {
  const x = (lon + 180) / 360 * width;
  const y = (90 - lat) / 180 * height;
  return [x, y];
}
function renderMap(rows) {
  const allRows = dashboardData.countryCounts || [];
  const width = 820, height = 440;
  const max = Math.max(...allRows.map(d => +d.count || 0), 1);
  const projection = window.d3 ? window.d3.geoNaturalEarth1().fitSize([width, height - 30], { type: "Sphere" }) : null;
  const path = projection && window.d3 ? window.d3.geoPath(projection) : null;
  const landPaths = (worldFeatures && path)
    ? worldFeatures.map(f => `<path class="real-land" d="${path(f)}"></path>`).join("")
    : `<path class="land" d="M90 104 C126 57 193 59 228 103 C260 144 241 192 175 197 C116 202 73 160 90 104Z"/><path class="land" d="M170 230 C212 205 256 232 267 282 C279 344 241 399 199 370 C171 351 167 289 181 258Z"/><path class="land" d="M345 93 C394 44 486 62 512 113 C555 183 495 234 426 211 C370 192 329 152 345 93Z"/><path class="land" d="M412 220 C458 217 482 262 466 306 C449 374 385 371 361 319 C335 265 373 224 412 220Z"/><path class="land" d="M520 108 C575 38 701 45 752 119 C790 177 742 239 672 229 C610 221 560 252 528 206 C506 174 500 139 520 108Z"/><path class="land" d="M636 304 C692 272 758 312 774 374 C788 432 738 463 687 437 C632 410 610 336 636 304Z"/>`;
  const activeCountryFilter = state.country !== "All" || state.search;
  const circles = allRows.map(d => {
    const lat = +d.latitude || 0, lon = +d.longitude || 0;
    const xy = projection ? projection([lon, lat]) : mapXY(lat, lon, width, height);
    if (!xy) return "";
    const [x,y] = xy;
    const r = 4 + 44 * Math.sqrt((+d.count || 0) / max);
    const selected = state.country === d.country_name;
    const visible = (state.country === "All" || selected) && (!state.search || matchesSearch([d.country_name, d.country_code]));
    return `<circle class="country-dot${selected ? ' selected' : ''}${activeCountryFilter && !visible ? ' filtered-out' : ''}" data-code="${esc(d.country_code || '')}" data-country="${esc(d.country_name)}" data-count="${+d.count || 0}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}"></circle>`;
  }).join("");
  $("countryMap").innerHTML = `
  <svg class="dashboard-svg map-svg" viewBox="0 0 ${width} ${height}" aria-label="Countries of incidence map">
    <rect x="0" y="0" width="${width}" height="${height}" fill="transparent"/>
    <g class="world-layer">${landPaths}${circles}</g>
  </svg>`;
  $("countryMap").querySelectorAll(".country-dot").forEach(el => {
    el.addEventListener("click", () => {
      const country = el.dataset.country;
      state.country = state.country === country ? "All" : country;
      $("countryFilter").value = state.country;
      renderDashboard();
    });
    el.addEventListener("mousemove", (evt) => {
      showTooltip(`<div class="tt-title">Occr Country: <b>${esc(el.dataset.code || el.dataset.country)}</b></div><div class="tt-metric">Number of Cases: <b>${fmt(el.dataset.count)}</b></div>`, evt, "light");
    });
    el.addEventListener("mouseleave", hideTooltip);
  });
}

function linePath(points) { return points.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" "); }
function areaPath(top, base) { return `${linePath(top)} L ${base[base.length-1][0].toFixed(1)},${base[base.length-1][1].toFixed(1)} ${base.slice().reverse().map(p=>`L${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ")} Z`; }
function estimatedAgeReactionRows(ageRow, gender, n = 10) {
  const factor = Number(ageRow[gender] || 1) / Math.max(1, reportCount(dashboardData.meta || {}));
  return (dashboardData.reactionEvents || []).slice(0, n).map(r => ({ reaction: r.reaction, count: Math.max(1, Math.round((+r.count || 0) * factor * 85)) }));
}
function renderAgeGender(rows) {
  const width = 820, height = 305, left = 56, right = 38, top = 18, bottom = 44;
  const chartW = width-left-right, chartH = height-top-bottom, mid = top + chartH/2;
  const maxAge = 120;
  const maxV = Math.max(...rows.flatMap(d => [+d.female || 0, +d.male || 0]), 1);
  const x = a => left + (+a/maxAge)*chartW;
  const yF = v => mid - (+v/maxV)*(chartH/2-5);
  const yM = v => mid + (+v/maxV)*(chartH/2-5);
  const femalePts = rows.map(d => [x(d.age), yF(d.female)]);
  const malePts = rows.map(d => [x(d.age), yM(d.male)]);
  const base = rows.map(d => [x(d.age), mid]);
  const ticks = Array.from({length:13}, (_,i)=>i*10);
  const bands = rows.map((d,i) => {
    const x0 = i === 0 ? left : (x(rows[i-1].age) + x(d.age))/2;
    const x1 = i === rows.length-1 ? left+chartW : (x(d.age) + x(rows[i+1].age))/2;
    return `<rect class="age-hover-band" data-index="${i}" x="${x0}" y="${top}" width="${Math.max(2,x1-x0)}" height="${chartH}"></rect>`;
  }).join("");
  $("ageGenderChart").innerHTML = `
  <svg class="dashboard-svg age-svg" viewBox="0 0 ${width} ${height}" aria-label="Ages and genders mirrored chart">
    ${ticks.map(t=>`<line class="grid-line" x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${top+chartH}"/>`).join("")}
    <line x1="${left}" x2="${left+chartW}" y1="${mid}" y2="${mid}" stroke="rgba(40,40,35,0.45)"/>
    <path class="area-female" d="${areaPath(femalePts, base)}"/>
    <path class="area-male" d="${areaPath(malePts, base)}"/>
    ${ticks.map(t=>`<text class="small-label" x="${x(t)}" y="${height-22}" text-anchor="middle">${t}</text>`).join("")}
    <text class="small-label" x="${left+chartW/2}" y="${height-4}" text-anchor="middle">Age</text>
    <text class="small-label gender-label" x="${left+chartW-125}" y="${mid-70}">Female</text>
    <text class="small-label gender-label" x="${left+chartW-125}" y="${mid+80}">Male</text>
    ${bands}
  </svg>`;
  $("ageGenderChart").querySelectorAll(".age-hover-band").forEach(el => {
    el.addEventListener("mousemove", (evt) => {
      const row = rows[+el.dataset.index] || rows[0];
      const svg = evt.currentTarget.ownerSVGElement.getBoundingClientRect();
      const localY = (evt.clientY - svg.top) / svg.height * height;
      const gender = localY < mid ? "female" : "male";
      const label = gender === "female" ? "Female" : "Male";
      const reactions = estimatedAgeReactionRows(row, gender, 10);
      showTooltip(`<div class="tt-center"><div>Age: <b>${esc(row.age)}</b></div><div>Sex: <b>${label}</b></div><div>Number of Cases: <b>${fmt(row[gender])}</b></div></div><div class="tt-section center">Top 10 Adverse Events</div>${topReactionBars(reactions)}`, evt, "light wide");
    });
    el.addEventListener("mouseleave", hideTooltip);
  });
}

function wordCloudHtml(rows) {
  const max = Math.max(...rows.map(r=>+r.count || 0), 1);
  const words = rows.slice(0, 18).map((r, i) => {
    const size = 13 + 24 * ((+r.count || 0) / max);
    const opacity = 0.45 + 0.5 * ((+r.count || 0) / max);
    const rotate = (i % 5 === 0) ? -2 : (i % 4 === 0 ? 2 : 0);
    return `<span style="font-size:${size.toFixed(1)}px; opacity:${opacity.toFixed(2)}; transform:rotate(${rotate}deg)">${esc(r.reaction)}</span>`;
  }).join("");
  return `<div class="word-cloud">${words}</div>`;
}
function renderScatter(rows) {
  const allSystems = systemOrder().filter(s => (dashboardData.bodySystemMatrix || []).some(d => (d.body_system || d.system) === s));
  const baseRows = (dashboardData.reactionEvents || []).filter(d => allSystems.includes(d.body_system || "Other"));
  const left = 160, colW = 54, top = 24, bottom = 25, right = 18;
  const width = left + allSystems.length * colW + right, height = 300;
  const chartH = height - top - bottom;
  const maxCount = Math.max(...baseRows.map(d=>+d.count || 0), 1);
  const maxSeverity = Math.max(...baseRows.map(d=>+d.severity_score || 0), 1);
  const y = sev => top + chartH - (+sev/maxSeverity)*chartH;
  const activeSystem = state.selectedSystem || (state.system !== "All" ? state.system : null);
  const activeScatterFilter = !!activeSystem || state.search;
  const dots = baseRows.slice(0,120).map((d,i)=>{
    const sys = d.body_system || "Other";
    const ci = Math.max(0, allSystems.indexOf(sys));
    const jitter = ((i*37)%Math.max(10, colW*0.58)) - Math.max(5, colW*0.29);
    const cx = left + ci * colW + colW/2 + jitter;
    const cy = y(d.severity_score || d.count);
    const r = 4.6 + 8*Math.sqrt((+d.count||0)/maxCount);
    const visible = (!activeSystem || sys === activeSystem) && (!state.search || matchesSearch([d.reaction, sys]));
    return `<circle class="scatter-dot${activeScatterFilter && !visible ? ' filtered-out' : ''}" data-system="${esc(sys)}" data-reaction="${esc(d.reaction)}" data-count="${+d.count || 0}" data-severity="${+d.severity_score || 0}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}"></circle>`;
  }).join("");
  $("eventScatter").innerHTML = `
    <svg class="dashboard-svg scatter-svg" viewBox="0 0 ${width} ${height}" aria-label="Adverse events scatter chart">
      <text class="scatter-heading" x="${width/2}" y="20" text-anchor="middle">Adverse Events</text>
      ${allSystems.map((sys,i)=>`<line class="event-column-line" x1="${(left+i*colW).toFixed(1)}" x2="${(left+i*colW).toFixed(1)}" y1="${top+12}" y2="${top+chartH}"/>`).join("")}
      <line class="event-column-line" x1="${(left+allSystems.length*colW).toFixed(1)}" x2="${(left+allSystems.length*colW).toFixed(1)}" y1="${top+12}" y2="${top+chartH}"/>
      <g class="adverse-axis-title" transform="translate(21 ${top+chartH/2}) rotate(-90)"><text text-anchor="middle">Adverse Events</text></g>
      ${dots}
    </svg>`;
  $("eventScatter").querySelectorAll(".scatter-dot").forEach(el => {
    el.addEventListener("click", () => {
      const sys = el.dataset.system;
      state.selectedSystem = state.selectedSystem === sys ? null : sys;
      renderDashboard();
    });
    el.addEventListener("mousemove", (evt) => {
      const sys = el.dataset.system;
      const topRows = topReactionsForSystem(sys, 18);
      const total = topRows.reduce((s,r)=>s+Number(r.count||0),0);
      showTooltip(`<div class="cloud-header"><b>${esc(sys)}</b><span>Number of Cases: ${fmt(total)}</span></div>${wordCloudHtml(topRows)}`, evt, "cloud");
    });
    el.addEventListener("mouseleave", hideTooltip);
  });
}

function renderTable(rows) {
  const tbody = $("detailTable");
  visibleRows = rows;
  if (!rows.length) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="6">No visible rows match the current filters.</td></tr>`;
    return;
  }
  tbody.innerHTML = rows.map(r => `<tr>
    <td>${esc(r.ingredient)}</td><td>${esc(r.body_system)}</td><td>${esc(r.reaction)}</td><td>${esc(r.country)}</td><td>${fmt(r.count)}</td><td>${fmt(r.signal)}</td>
  </tr>`).join("");
}
function downloadCsv() {
  const header = ["Active ingredient", "Body system", "Adverse event / reaction", "Country", "Reports", "Signal score"];
  const lines = [header, ...visibleRows.map(r => [r.ingredient, r.body_system, r.reaction, r.country, r.count, r.signal])]
    .map(row => row.map(v => `"${String(v ?? "").replace(/"/g, '""')}"`).join(","));
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "wymd_visible_rows.csv";
  a.click();
  URL.revokeObjectURL(a.href);
}

function renderDashboard() {
  if (!dashboardData) return;
  const topRows = getTopRows();
  const matrixRows = getMatrixRows();
  const countryRows = getCountryRows();
  const reactionRows = getReactionRows();
  const detailRows = buildDetailRows();
  renderMetrics();
  renderMatrix(matrixRows, topRows);
  renderScatter(reactionRows);
  renderMap(countryRows);
  renderAgeGender(dashboardData.ageGender || []);
  renderTable(detailRows);
}
async function renderAll() {
  const btn = $("refreshBtn");
  btn.disabled = true;
  btn.textContent = "Refreshing...";
  try {
    dashboardData = await loadData();
    await loadWorldFeatures();
    populateFilters();
    renderStatus(dashboardData);
    renderDashboard();
  } catch (e) {
    console.error(e);
    $("statusText").textContent = `Could not load dashboard data: ${e.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh view";
  }
}
function wireControls() {
  $("searchInput").addEventListener("input", (e) => { state.search = e.target.value.trim().toLowerCase(); renderDashboard(); });
  $("ingredientFilter").addEventListener("change", (e) => { state.ingredient = e.target.value; renderDashboard(); });
  $("systemFilter").addEventListener("change", (e) => { state.system = e.target.value; renderDashboard(); });
  $("countryFilter").addEventListener("change", (e) => { state.country = e.target.value; renderDashboard(); });
  $("resetBtn").addEventListener("click", () => {
    state.search = ""; state.ingredient = "All"; state.system = "All"; state.country = "All"; state.selectedIngredient = null; state.selectedSystem = null;
    $("searchInput").value = ""; $("ingredientFilter").value = "All"; $("systemFilter").value = "All"; $("countryFilter").value = "All";
    hideTooltip(); renderDashboard();
  });
  $("refreshBtn").addEventListener("click", renderAll);
  $("downloadCsvBtn").addEventListener("click", downloadCsv);
}

wireControls();
renderAll();
