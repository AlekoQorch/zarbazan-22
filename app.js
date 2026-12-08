(() => {
  const API = "https://api.companyinfo.ge/api";
  const state = {
    query: "",
    results: [],
    selected: null,
    networkData: null,
    circles: new Set([1]),
    view: "graph",
    network: null,
    searchTimer: null,
    searchRequestId: 0,
    expandedCompanyId: null,
    expandedPersonId: null,
  };

  const els = {
    searchInput: document.getElementById("searchInput"),
    clearBtn: document.getElementById("clearBtn"),
    searchStatus: document.getElementById("searchStatus"),
    results: document.getElementById("results"),
    workspace: document.getElementById("workspace"),
    personBanner: document.getElementById("personBanner"),
    stats: document.getElementById("stats"),
    board: document.getElementById("board"),
    listHint: document.getElementById("listHint"),
    graphView: document.getElementById("graphView"),
    graphNote: document.getElementById("graphNote"),
    connectionList: document.getElementById("connectionList"),
    loadingOverlay: document.getElementById("loadingOverlay"),
    detail: document.getElementById("detail"),
  };

  function escapeHtml(v) {
    return String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  async function apiGet(path) {
    const res = await fetch(`${API}/${path.replace(/^\//, "")}`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`API ${res.status}`);
    return res.json();
  }

  function isPersonalId(q) {
    return /^\d{11}$/.test(q.trim());
  }

  let peopleIndex = null;
  let peopleIndexPromise = null;

  function loadPeopleIndex() {
    if (peopleIndex) return Promise.resolve(peopleIndex);
    if (peopleIndexPromise) return peopleIndexPromise;
    peopleIndexPromise = fetch("./people-index.json")
      .then((r) => r.json())
      .then((items) => {
        peopleIndex = (items || []).map((it) => ({
          id: it.id || null,
          name: String(it.name || "").replace(/^:\s*/, "").trim(),
          idNumber: String(it.idNumber || "").trim(),
        }));
        return peopleIndex;
      })
      .catch((err) => {
        console.error(err);
        peopleIndex = [];
        return peopleIndex;
      });
    return peopleIndexPromise;
  }

  // Prefetch index immediately
  loadPeopleIndex();

  function rankLocalMatch(person, q) {
    const name = person.name;
    const nameL = name.toLowerCase();
    const qL = q.toLowerCase();
    const pid = person.idNumber;
    if (pid && pid.startsWith(q)) return 0;
    if (name.startsWith(q) || nameL.startsWith(qL)) return 1;
    const parts = name.split(/\s+/);
    if (parts.some((p) => p.startsWith(q) || p.toLowerCase().startsWith(qL))) return 2;
    if (name.includes(q) || nameL.includes(qL)) return 3;
    return 99;
  }

  async function searchPeople(query) {
    const q = query.trim();
    if (q.length < 1) return [];

    const index = await loadPeopleIndex();

    // Instant local search from our dataset (max 5)
    const scored = [];
    for (const person of index) {
      const rank = rankLocalMatch(person, q);
      if (rank < 99) scored.push({ rank, person });
    }
    scored.sort(
      (a, b) => a.rank - b.rank || a.person.name.localeCompare(b.person.name, "ka")
    );
    const local = scored.slice(0, 5).map(({ person }) => ({
      id: person.id,
      name: person.name,
      idNumber: person.idNumber,
    }));
    if (local.length) return local;

    // Fallback to live API only if local has nothing (e.g. brand-new name)
    if (isPersonalId(q)) {
      const params = new URLSearchParams({ page: "1", idNumber: q });
      const data = await apiGet(`people/search?${params}`);
      return (data.items || []).slice(0, 5);
    }
    if (q.length < 2) return [];
    try {
      let suggestions = await apiGet(`person/${encodeURIComponent(q)}`);
      if (!Array.isArray(suggestions) || !suggestions.length) {
        const params = new URLSearchParams({ page: "1", name: q });
        const data = await apiGet(`people/search?${params}`);
        suggestions = data.items || [];
      }
      return suggestions.slice(0, 5).map((it) => ({
        id: it.id,
        name: String(it.name || "").replace(/^:\s*/, "").trim(),
        idNumber: it.idNumber,
        nationality: it.nationality,
        compCnt: it.compCnt,
      }));
    } catch (err) {
      console.error(err);
      return [];
    }
  }

  async function resolvePersonId(person) {
    if (person && person.id && typeof person.id === "number") return person;
    if (person && person.id && /^\d+$/.test(String(person.id))) {
      return { ...person, id: Number(person.id) };
    }
    const idNumber = (person && person.idNumber) || "";
    if (!/^\d{11}$/.test(idNumber)) {
      throw new Error("პირის იდენტიფიკატორი ვერ მოიძებნა");
    }
    const params = new URLSearchParams({ page: "1", idNumber });
    const data = await apiGet(`people/search?${params}`);
    const hit = (data.items || [])[0];
    if (!hit || !hit.id) throw new Error("CompanyInfo-ში ვერ მოიძებნა");
    return {
      id: hit.id,
      name: hit.name || person.name,
      idNumber: hit.idNumber || idNumber,
      nationality: hit.nationality,
      compCnt: hit.compCnt,
    };
  }

  function analyzeGraph(graph, seedId) {
    const nodes = {};
    for (const n of graph.nodes || []) nodes[n.id] = { ...n };
    const edges = graph.edges || [];
    const seed = `person${seedId}`;

    for (const e of edges) {
      for (const x of [e.from, e.to]) {
        if (x.startsWith("person") && !nodes[x]) {
          nodes[x] = { id: x, label: null, idCode: null, group: "user" };
        }
      }
    }

    const p2c = new Map();
    const c2p = new Map();
    const add = (map, k, v) => {
      if (!map.has(k)) map.set(k, new Set());
      map.get(k).add(v);
    };
    for (const e of edges) {
      const a = e.from;
      const b = e.to;
      if (a.startsWith("person") && b.startsWith("company")) {
        add(p2c, a, b);
        add(c2p, b, a);
      } else if (b.startsWith("person") && a.startsWith("company")) {
        add(p2c, b, a);
        add(c2p, a, b);
      }
    }

    const seedCompanies = p2c.get(seed) || new Set();
    const circle1 = new Set();
    const circle1Rows = [];
    for (const comp of seedCompanies) {
      for (const p of c2p.get(comp) || []) {
        if (p === seed) continue;
        circle1.add(p);
        circle1Rows.push([p, comp]);
      }
    }

    const circle2Rows = [];
    for (const p1 of circle1) {
      for (const comp of p2c.get(p1) || []) {
        if (seedCompanies.has(comp)) continue;
        for (const p2 of c2p.get(comp) || []) {
          if (p2 === seed || p2 === p1 || circle1.has(p2)) continue;
          circle2Rows.push([p2, comp, p1]);
        }
      }
    }

    const people = {};
    const companies = {};
    const links = [];
    const linkset = new Set();

    const personKey = (pid) => {
      const n = nodes[pid] || {};
      const idNum = n.idCode || "";
      const name = n.label || pid;
      if (!n.label || String(n.label).startsWith("person")) return null;
      return { key: idNum ? `pid:${idNum}` : `name:${name}`, name, personalId: idNum || "" };
    };

    const companyKey = (cid) => {
      const n = nodes[cid] || {};
      const code = n.idCode || "";
      const name = n.label || cid;
      const key = code ? `co:${code}` : `co:${name}`;
      companies[key] = { id: key, name, code };
      return key;
    };

    const upsertPerson = (pid, circle) => {
      const info = personKey(pid);
      if (!info) return null;
      const prev = people[info.key];
      if (!prev || prev.circle > circle) {
        people[info.key] = {
          id: info.key,
          name: info.name,
          personalId: info.personalId,
          circle,
        };
      }
      return info.key;
    };

    const addLink = (a, b, circle) => {
      if (!a || !b) return;
      const k = `${a}|${b}|${circle}`;
      if (linkset.has(k)) return;
      linkset.add(k);
      links.push({ from: a, to: b, circle });
    };

    const seedKey = upsertPerson(seed, 0);
    for (const [p, comp] of circle1Rows) {
      const pk = upsertPerson(p, 1);
      const ck = companyKey(comp);
      addLink(seedKey, ck, 1);
      addLink(pk, ck, 1);
    }
    for (const [p2, comp, p1] of circle2Rows) {
      const p1k = upsertPerson(p1, 1);
      const p2k = upsertPerson(p2, 2);
      const ck = companyKey(comp);
      addLink(p1k, ck, 2);
      addLink(p2k, ck, 2);
    }
    for (const comp of seedCompanies) {
      addLink(seedKey, companyKey(comp), 1);
    }

    const peopleList = Object.values(people);
    return {
      people,
      companies,
      links,
      stats: {
        companies: Object.keys(companies).length,
        circle1: peopleList.filter((p) => p.circle === 1).length,
        circle2People: peopleList.filter((p) => p.circle === 2).length,
        links: links.length,
      },
    };
  }

  function setStatus(text) {
    els.searchStatus.textContent = text || "";
  }

  function setLoading(on) {
    els.loadingOverlay.classList.toggle("hidden", !on);
  }

  function renderResults(items) {
    if (!items.length) {
      els.results.classList.add("hidden");
      els.results.innerHTML = "";
      return;
    }
    els.results.classList.remove("hidden");
    els.results.innerHTML = items
      .slice(0, 5)
      .map((it, i) => {
        const name = String(it.name || "").replace(/^:\s*/, "").trim();
        return `<button type="button" class="result-item" data-idx="${i}">
          <p class="name">${escapeHtml(name)}</p>
          <p class="pid">${escapeHtml(it.idNumber || "პირადი ნომერი —")}</p>
        </button>`;
      })
      .join("");
  }

  async function onSearchInput() {
    const q = els.searchInput.value.trim();
    state.query = q;
    els.clearBtn.classList.toggle("hidden", !q);
    clearTimeout(state.searchTimer);

    if (q.length < 1) {
      state.results = [];
      renderResults([]);
      setStatus("");
      return;
    }

    const requestId = ++state.searchRequestId;
    // Local index is instant — tiny debounce only to avoid work on every key
    state.searchTimer = setTimeout(async () => {
      try {
        const items = await searchPeople(q);
        if (requestId !== state.searchRequestId) return;
        if (els.searchInput.value.trim() !== q) return;
        state.results = items.slice(0, 5);
        renderResults(state.results);
        setStatus(
          state.results.length
            ? `${state.results.length} შემოთავაზება`
            : "ვერ მოიძებნა"
        );
      } catch (err) {
        if (requestId !== state.searchRequestId) return;
        console.error(err);
        setStatus("ძიება ვერ მოხერხდა");
        renderResults([]);
      }
    }, 40);
  }

  function renderPersonBanner(name, person, stats) {
    const href = person.idNumber
      ? `https://companyinfo.ge/ka/people/search?name=${encodeURIComponent(name)}&idNumber=${encodeURIComponent(person.idNumber)}`
      : `https://companyinfo.ge/ka/people/search?name=${encodeURIComponent(name)}`;
    const meta = [person.nationality, person.compCnt != null ? `${person.compCnt} კომპანია რეესტრში` : ""]
      .filter(Boolean)
      .join(" · ");
    els.personBanner.innerHTML = `
      <div class="profile-top">
        <div>
          <h2>${escapeHtml(name)}</h2>
          <p class="pid">${escapeHtml(person.idNumber || "პირადი ნომერი —")}</p>
          ${meta ? `<p class="meta">${escapeHtml(meta)}</p>` : ""}
        </div>
        <a class="profile-link" href="${href}" target="_blank" rel="noopener">CompanyInfo ↗</a>
      </div>
    `;
  }

  function renderStats(stats) {
    if (!stats) {
      els.stats.innerHTML = "";
      return;
    }
    els.stats.innerHTML = `
      <div class="stat"><b>${stats.circle1}</b><span>თანამეწილე · წრე I</span></div>
      <div class="stat"><b>${stats.circle2People}</b><span>მე-2 წრე</span></div>
      <div class="stat"><b>${stats.companies}</b><span>კომპანია</span></div>
      <div class="stat"><b>${stats.links}</b><span>კავშირი</span></div>
    `;
  }

  async function selectPerson(person) {
    els.results.classList.add("hidden");
    els.workspace.classList.remove("hidden");
    let name = String(person.name || "").replace(/^:\s*/, "").trim();
    renderPersonBanner(name, person, null);
    renderStats(null);
    els.detail.innerHTML = `<p class="detail-empty">აირჩიეთ პირი ან კომპანია სიიდან / რუკიდან დეტალებისთვის</p>`;
    setLoading(true);
    setStatus("");
    state.expandedCompanyId = null;
    state.expandedPersonId = null;

    try {
      const resolved = await resolvePersonId(person);
      state.selected = resolved;
      name = String(resolved.name || name).replace(/^:\s*/, "").trim();
      renderPersonBanner(name, resolved, null);

      const level = state.circles.has(2) ? 4 : 2;
      const graph = await apiGet(`relationship-graph?person=${resolved.id}&level=${level}`);
      state.networkData = analyzeGraph(graph, resolved.id);
      const seedKey = resolved.idNumber ? `pid:${resolved.idNumber}` : `name:${name}`;
      if (!state.networkData.people[seedKey]) {
        state.networkData.people[seedKey] = {
          id: seedKey,
          name,
          personalId: resolved.idNumber || "",
          circle: 0,
        };
      } else {
        state.networkData.people[seedKey].circle = 0;
        state.networkData.people[seedKey].name = name;
        state.networkData.people[seedKey].personalId =
          resolved.idNumber || state.networkData.people[seedKey].personalId;
      }
      renderPersonBanner(name, resolved, state.networkData.stats);
      renderStats(state.networkData.stats);
      try {
        refreshViews();
      } catch (viewErr) {
        console.error(viewErr);
        els.graphView.innerHTML = `<p class="empty-state">რუკა ვერ დაიხატა</p>`;
      }
    } catch (err) {
      console.error(err);
      els.connectionList.innerHTML = `<p class="empty-state">კავშირების ჩატვირთვა ვერ მოხერხდა</p>`;
      if (state.network) {
        try { state.network.destroy(); } catch (_) {}
        state.network = null;
      }
      els.graphView.innerHTML = `<p class="empty-state">კავშირების ჩატვირთვა ვერ მოხერხდა</p>`;
    } finally {
      setLoading(false);
    }
  }

  function showDetail(kind, meta) {
    if (kind === "person") {
      const circleLabel =
        meta.circle === 0 ? "არჩეული პირი" : meta.circle === 1 ? "თანამეწილე · წრე I" : "მეორე წრე";
      const href = meta.personalId
        ? `https://companyinfo.ge/ka/people/search?name=${encodeURIComponent(meta.name)}&idNumber=${encodeURIComponent(meta.personalId)}`
        : `https://companyinfo.ge/ka/people/search?name=${encodeURIComponent(meta.name)}`;
      els.detail.innerHTML = `
        <h3>${escapeHtml(meta.name)}</h3>
        <p class="pid-lg">${escapeHtml(meta.personalId || "პირადი ნომერი —")}</p>
        <p>${circleLabel}</p>
        <p><a href="${href}" target="_blank" rel="noopener">გახსნა CompanyInfo-ში</a></p>
      `;
    } else {
      const href = meta.code
        ? `https://companyinfo.ge/ka/corporations/search?name=${encodeURIComponent(meta.name)}&idCode=${encodeURIComponent(meta.code)}`
        : `https://companyinfo.ge/ka/corporations/search?name=${encodeURIComponent(meta.name)}`;
      els.detail.innerHTML = `
        <h3>${escapeHtml(meta.name)}</h3>
        <p class="pid-lg">${escapeHtml(meta.code || "კოდი —")}</p>
        <p>კომპანია</p>
        <p><a href="${href}" target="_blank" rel="noopener">გახსნა CompanyInfo-ში</a></p>
      `;
    }
  }

  function buildTreeModel() {
    const data = state.networkData;
    if (!data) return null;
    const showC2 = state.circles.has(2);
    const seed = Object.values(data.people).find((p) => p.circle === 0);
    if (!seed) return null;

    const seedCompanies = new Set();
    const personCompanies = new Map();

    const addPersonCompany = (personId, companyId) => {
      if (!personCompanies.has(personId)) personCompanies.set(personId, new Set());
      personCompanies.get(personId).add(companyId);
    };

    for (const l of data.links) {
      const personId = l.from.startsWith("co:") ? l.to : l.from;
      const companyId = l.from.startsWith("co:") ? l.from : l.to;
      const person = data.people[personId];
      const company = data.companies[companyId];
      if (!person || !company) continue;
      addPersonCompany(personId, companyId);
      if (personId === seed.id) seedCompanies.add(companyId);
    }

    const coToC1 = new Map();
    for (const companyId of seedCompanies) {
      const people = [];
      for (const [personId, cos] of personCompanies) {
        if (personId === seed.id) continue;
        const person = data.people[personId];
        if (!person || person.circle !== 1) continue;
        if (!cos.has(companyId)) continue;
        people.push(person);
      }
      people.sort((a, b) => a.name.localeCompare(b.name, "ka"));
      coToC1.set(companyId, people);
    }

    const c2ByPerson = new Map();
    if (showC2) {
      for (const [personId, cos] of personCompanies) {
        const person = data.people[personId];
        if (!person || person.circle !== 1) continue;
        const groups = [];
        for (const companyId of cos) {
          if (seedCompanies.has(companyId)) continue;
          const company = data.companies[companyId];
          if (!company) continue;
          const others = [];
          for (const [otherId, otherCos] of personCompanies) {
            if (otherId === personId || otherId === seed.id) continue;
            if (!otherCos.has(companyId)) continue;
            const other = data.people[otherId];
            if (!other || other.circle !== 2) continue;
            others.push(other);
          }
          if (!others.length) continue;
          others.sort((a, b) => a.name.localeCompare(b.name, "ka"));
          groups.push({ company, people: others });
        }
        groups.sort((a, b) => a.company.name.localeCompare(b.company.name, "ka"));
        if (groups.length) c2ByPerson.set(personId, groups);
      }
    }

    const columns = [...seedCompanies]
      .map((id) => data.companies[id])
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name, "ka"))
      .map((company) => ({
        company,
        people: coToC1.get(company.id) || [],
      }));

    return { seed, columns, c2ByPerson, showC2 };
  }

  function shorten(s, n) {
    const t = String(s || "");
    return t.length > n ? t.slice(0, n - 1) + "…" : t;
  }

  function estimateTextWidth(text, size, weight) {
    const avg = weight >= 700 ? size * 0.62 : size * 0.55;
    return Math.ceil(String(text || "").length * avg);
  }

  function drawGraph() {
    if (state.network) {
      try { state.network.destroy(); } catch (_) {}
      state.network = null;
    }

    const tree = buildTreeModel();
    if (!tree) {
      els.graphView.innerHTML = `<p class="empty-state">კავშირები ვერ მოიძებნა</p>`;
      els.graphNote.classList.add("hidden");
      return;
    }

    const { seed, columns, c2ByPerson, showC2 } = tree;
    if (
      state.expandedCompanyId &&
      !columns.some((c) => c.company.id === state.expandedCompanyId)
    ) {
      state.expandedCompanyId = null;
      state.expandedPersonId = null;
    }

    const PAD_X = 24;
    const PAD_TOP = 28;
    const SEED_H = 56;
    const CO_H = 48;
    const PERSON_H = 36;
    const C2_H = 32;
    const GAP_Y1 = 48;
    const GAP_Y2 = 28;
    const COL_GAP = 16;
    const PERSON_GAP = 10;
    const C2_GAP = 8;
    const PERSON_W = 168;
    const C2_W = 150;

    const laid = columns.map((col) => {
      const open = state.expandedCompanyId === col.company.id;
      const label = shorten(col.company.name, open ? 26 : 18);
      const collapsedW = Math.max(148, estimateTextWidth(label, 12, 700) + 56);
      const openW = Math.max(
        200,
        estimateTextWidth(label, 13, 700) + 56,
        PERSON_W
      );
      return {
        ...col,
        open,
        label,
        blockW: open ? openW : collapsedW,
      };
    });

    const contentW =
      laid.reduce((s, c) => s + c.blockW, 0) + Math.max(laid.length - 1, 0) * COL_GAP;
    const seedLabel = shorten(seed.name, 28);
    const seedW = Math.max(220, estimateTextWidth(seedLabel, 16, 700) + 48);
    const width = Math.max(contentW, seedW, 320) + PAD_X * 2;

    let x = PAD_X + Math.max(0, (width - PAD_X * 2 - contentW) / 2);
    for (const col of laid) {
      col.x = x;
      col.cx = x + col.blockW / 2;
      x += col.blockW + COL_GAP;
    }

    const seedX = width / 2;
    const seedY = PAD_TOP + SEED_H / 2;
    const coY = PAD_TOP + SEED_H + GAP_Y1 + CO_H / 2;
    const branchTop = PAD_TOP + SEED_H + GAP_Y1 + CO_H + GAP_Y2;

    const hits = new Map();
    hits.set(seed.id, { kind: "person", meta: seed });
    const lines = [];
    const nodes = [];

    if (laid.length) {
      const busY = seedY + SEED_H / 2 + 16;
      lines.push(`<path d="M${seedX} ${seedY + SEED_H / 2} V${busY}" class="map-link seed" />`);
      if (laid.length > 1) {
        lines.push(
          `<path d="M${laid[0].cx} ${busY} H${laid[laid.length - 1].cx}" class="map-link seed" />`
        );
      }
      for (const col of laid) {
        lines.push(
          `<path d="M${col.cx} ${busY} V${coY - CO_H / 2}" class="map-link seed" />`
        );
      }
    }

    nodes.push(`
      <g class="map-node seed" data-kind="person" data-id="${escapeHtml(seed.id)}" transform="translate(${seedX}, ${seedY})">
        <title>${escapeHtml(seed.name)} · ${escapeHtml(seed.personalId || "")}</title>
        <rect x="${-seedW / 2}" y="${-SEED_H / 2}" width="${seedW}" height="${SEED_H}" rx="16" />
        <text class="t-kicker" y="-8">არჩეული</text>
        <text class="t-main" y="12">${escapeHtml(seedLabel)}</text>
      </g>`);

    let branchBottom = branchTop;
    const openCol = laid.find((c) => c.open);

    for (const col of laid) {
      hits.set(col.company.id, { kind: "company", meta: col.company });
      const chevron = col.open ? "▾" : "▸";
      nodes.push(`
        <g class="map-node co ${col.open ? "is-open is-active" : "is-folded"}" data-kind="company" data-id="${escapeHtml(col.company.id)}" transform="translate(${col.cx}, ${coY})">
          <title>${escapeHtml(col.company.name)} · ${escapeHtml(col.company.code || "")}</title>
          <rect x="${-col.blockW / 2}" y="${-CO_H / 2}" width="${col.blockW}" height="${CO_H}" rx="12" />
          <text class="t-chev" x="${-col.blockW / 2 + 14}" y="1">${chevron}</text>
          <text class="t-main" y="${col.open ? -4 : 1}">${escapeHtml(col.label)}</text>
          <text class="t-sub" y="${col.open ? 14 : 16}">${col.people.length} თანამეწილე</text>
        </g>`);
    }

    if (openCol) {
      lines.push(
        `<path d="M${openCol.cx} ${coY + CO_H / 2} V${branchTop - 10}" class="map-link c1" />`
      );

      let y = branchTop;
      const shownPeople = openCol.people.slice(0, 40);
      const truncatedPeople = openCol.people.length > shownPeople.length;

      shownPeople.forEach((p, i) => {
        hits.set(p.id, { kind: "person", meta: p });
        const c2Groups = showC2 ? c2ByPerson.get(p.id) || [] : [];
        const c2Count = c2Groups.reduce((n, g) => n + g.people.length, 0);
        const personOpen = state.expandedPersonId === p.id && c2Count > 0;
        const px = openCol.cx;
        const py = y + PERSON_H / 2;

        if (i === 0) {
          lines.push(
            `<path d="M${openCol.cx} ${branchTop - 10} V${py - PERSON_H / 2}" class="map-link c1" />`
          );
        } else {
          lines.push(
            `<path d="M${px} ${py - PERSON_H / 2 - PERSON_GAP} V${py - PERSON_H / 2}" class="map-link c1 soft" />`
          );
        }

        const pChevron = c2Count
          ? `<text class="t-chev" x="${-PERSON_W / 2 + 12}" y="1">${personOpen ? "▾" : "▸"}</text>`
          : "";
        nodes.push(`
          <g class="map-node c1 ${personOpen ? "is-open is-active" : ""} ${c2Count ? "is-expandable" : ""}" data-kind="person" data-id="${escapeHtml(p.id)}" data-expandable="${c2Count ? "1" : "0"}" transform="translate(${px}, ${py})">
            <title>${escapeHtml(p.name)} · ${escapeHtml(p.personalId || "")}${c2Count ? ` · წრე II: ${c2Count}` : ""}</title>
            <rect x="${-PERSON_W / 2}" y="${-PERSON_H / 2}" width="${PERSON_W}" height="${PERSON_H}" rx="10" />
            ${pChevron}
            <text class="t-main" y="${c2Count ? -3 : 1}">${escapeHtml(shorten(p.name, 16))}</text>
            <text class="t-sub" y="${c2Count ? 12 : 13}">${c2Count ? `წრე II · ${c2Count}` : escapeHtml(p.personalId || "—")}</text>
          </g>`);

        y += PERSON_H + PERSON_GAP;

        if (personOpen) {
          const flat = [];
          for (const g of c2Groups) {
            for (const other of g.people.slice(0, 12)) {
              flat.push({ person: other, company: g.company });
            }
          }
          const shownC2 = flat.slice(0, 24);
          const nestLeft = px - C2_W / 2 - 8;
          lines.push(
            `<path d="M${px} ${py + PERSON_H / 2} V${y - 4}" class="map-link c2" />`
          );

          shownC2.forEach((item, j) => {
            hits.set(item.person.id, { kind: "person", meta: item.person });
            const cx = nestLeft + C2_W / 2 + 18;
            const cy = y + C2_H / 2;
            if (j === 0) {
              lines.push(
                `<path d="M${px} ${y - 4} H${cx} V${cy - C2_H / 2}" class="map-link c2" />`
              );
            } else {
              lines.push(
                `<path d="M${cx} ${cy - C2_H / 2 - C2_GAP} V${cy - C2_H / 2}" class="map-link c2 soft" />`
              );
            }
            nodes.push(`
              <g class="map-node c2" data-kind="person" data-id="${escapeHtml(item.person.id)}" transform="translate(${cx}, ${cy})">
                <title>${escapeHtml(item.person.name)} · ${escapeHtml(item.company.name)}</title>
                <rect x="${-C2_W / 2}" y="${-C2_H / 2}" width="${C2_W}" height="${C2_H}" rx="9" />
                <text class="t-main" y="-2">${escapeHtml(shorten(item.person.name, 15))}</text>
                <text class="t-sub" y="11">${escapeHtml(shorten(item.company.name, 16))}</text>
              </g>`);
            y += C2_H + C2_GAP;
          });
          if (flat.length > shownC2.length) {
            nodes.push(
              `<text class="map-more" x="${nestLeft + C2_W / 2 + 18}" y="${y + 2}">+${flat.length - shownC2.length} სიაში</text>`
            );
            y += 18;
          }
          y += 6;
        }
      });

      if (truncatedPeople) {
        nodes.push(
          `<text class="map-more" x="${openCol.cx}" y="${y + 4}">+${openCol.people.length - shownPeople.length} სიაში</text>`
        );
        y += 20;
      }
      branchBottom = y;
    } else {
      branchBottom = coY + CO_H / 2 + 28;
    }

    const height = Math.max(branchBottom + 36, coY + CO_H / 2 + 48);
    const note = openCol
      ? showC2
        ? "კომპანიაზე დაწკაპუნე გასაშლელად · თანამეწილეზე — წრე II"
        : "კომპანიაზე დაწკაპუნე — მხოლოდ ერთი იშლება"
      : "დააწკაპუნე კომპანიაზე, რომ თანამეწილეები ჩამოიშალოს";

    els.graphView.innerHTML = `
      <svg class="hierarchy-map" viewBox="0 0 ${Math.ceil(width)} ${Math.ceil(height)}" width="${Math.ceil(width)}" height="${Math.ceil(height)}" role="img" aria-label="კავშირების რუკა">
        <g class="map-lines">${lines.join("")}</g>
        <g class="map-nodes">${nodes.join("")}</g>
      </svg>
    `;

    els.graphView.querySelectorAll(".map-node").forEach((el) => {
      el.addEventListener("click", () => {
        const kind = el.dataset.kind;
        const id = el.dataset.id;
        const hit = hits.get(id);
        if (hit) showDetail(hit.kind, hit.meta);

        if (kind === "company") {
          state.expandedCompanyId = state.expandedCompanyId === id ? null : id;
          state.expandedPersonId = null;
          drawGraph();
          return;
        }
        if (kind === "person" && el.classList.contains("c1") && el.dataset.expandable === "1") {
          state.expandedPersonId = state.expandedPersonId === id ? null : id;
          drawGraph();
          return;
        }
        els.graphView.querySelectorAll(".map-node.is-active").forEach((n) => {
          if (!n.classList.contains("is-open")) n.classList.remove("is-active");
        });
        el.classList.add("is-active");
      });
    });

    els.graphNote.classList.remove("hidden");
    els.graphNote.textContent = note;
  }

  function drawList() {
    const data = state.networkData;
    const rows = [];
    for (const l of data.links) {
      if (l.circle === 2 && !state.circles.has(2)) continue;
      const personId = l.from.startsWith("co:") ? l.to : l.from;
      const companyId = l.from.startsWith("co:") ? l.from : l.to;
      const person = data.people[personId];
      const company = data.companies[companyId];
      if (!person || person.circle === 0 || !company) continue;
      if (person.circle === 2 && !state.circles.has(2)) continue;
      rows.push({ person, company, circle: person.circle });
    }

    const uniq = new Map();
    for (const r of rows) {
      const k = `${r.person.id}|${r.company.id}`;
      if (!uniq.has(k)) uniq.set(k, r);
    }
    const list = [...uniq.values()].sort(
      (a, b) => a.circle - b.circle || a.person.name.localeCompare(b.person.name, "ka")
    );

    const c1 = list.filter((r) => r.circle === 1);
    const c2 = list.filter((r) => r.circle === 2);
    els.listHint.textContent = state.circles.has(2)
      ? `${c1.length} თანამეწილე · ${c2.length} მე-2 წრის ჩანაწერი`
      : `${c1.length} თანამეწილე`;

    if (!list.length) {
      els.connectionList.innerHTML = `<p class="empty-state">კავშირები ვერ მოიძებნა</p>`;
      return;
    }

    const blocks = [];
    const flat = [];
    const pushSection = (title, items) => {
      if (!items.length) return;
      blocks.push(`<p class="section-title">${escapeHtml(title)}</p>`);
      for (const r of items) {
        const i = flat.length;
        flat.push(r);
        blocks.push(`<div class="conn-row" data-i="${i}">
          <span class="dot c${r.circle}"></span>
          <div>
            <p class="title">${escapeHtml(r.person.name)}</p>
            <p class="sub">${escapeHtml(r.person.personalId || "პირადი ნომერი —")}<br>${escapeHtml(r.company.name)}${r.company.code ? " · " + escapeHtml(r.company.code) : ""}</p>
          </div>
        </div>`);
      }
    };

    pushSection(`თანამეწილეები · წრე I (${c1.length})`, c1);
    if (state.circles.has(2)) {
      pushSection(`მათი სხვა კომპანიების მეწილეები · წრე II (${c2.length})`, c2);
    }

    els.connectionList.innerHTML = blocks.join("");
    els.connectionList.querySelectorAll(".conn-row").forEach((row) => {
      row.addEventListener("click", () => {
        els.connectionList.querySelectorAll(".conn-row").forEach((r) => r.classList.remove("is-active"));
        row.classList.add("is-active");
        showDetail("person", flat[Number(row.dataset.i)].person);
      });
    });
  }

  function refreshViews() {
    if (!state.networkData) return;

    els.board.classList.remove("mode-list", "mode-graph", "mode-split");
    els.board.classList.add(`mode-${state.view}`);
    els.board.classList.toggle("depth-2", state.circles.has(2));

    if (state.view === "list") {
      drawList();
    } else if (state.view === "graph") {
      drawGraph();
    } else {
      drawList();
      drawGraph();
    }
  }

  els.searchInput.addEventListener("input", onSearchInput);
  els.searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && state.results[0]) {
      e.preventDefault();
      selectPerson(state.results[0]);
    }
  });
  els.clearBtn.addEventListener("click", () => {
    els.searchInput.value = "";
    els.clearBtn.classList.add("hidden");
    state.results = [];
    renderResults([]);
    setStatus("");
    els.searchInput.focus();
  });
  els.results.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-idx]");
    if (!btn) return;
    const person = state.results[Number(btn.dataset.idx)];
    if (person) selectPerson(person);
  });

  document.querySelectorAll("#circleFilter button").forEach((btn) => {
    btn.addEventListener("click", async () => {
      document.querySelectorAll("#circleFilter button").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      const next = new Set(btn.dataset.circles.split(",").map(Number));
      const needRefetch = next.has(2) && !state.circles.has(2) && state.selected;
      state.circles = next;
      if (needRefetch) await selectPerson(state.selected);
      else refreshViews();
    });
  });

  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-view]").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      state.view = btn.dataset.view;
      refreshViews();
    });
  });

  setTimeout(() => els.searchInput.focus(), 80);
})();
