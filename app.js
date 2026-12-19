(() => {
  "use strict";

  const STORAGE_KEY = "xingce_ai_study_state_v1";
  const UNLOCK_KEY = "xingce_ai_unlock_code_v1";
  const CUSTOM_PACKS_KEY = "xingce_ai_custom_packs_v1";

  const ERROR_TAGS = [
    "主旨抓偏",
    "片面分述",
    "无中生有",
    "过度引申",
    "词义搭配不清",
    "语境对应漏看",
    "纠结超时"
  ];

  const DEFAULT_WEIGHTS = {
    "常识判断": 0.5,
    "言语理解与表达": 0.8,
    "数量关系": 0.8,
    "判断推理": 0.8,
    "资料分析": 1.0
  };

  // Runtime memory
  let quizBank = null;      // { papers, questions }
  let qMap = new Map();     // id -> public question
  let reviewVault = null;   // decoded lazily only on report / mistake review
  let timerHandle = null;

  // Persistent user state
  let store = loadStore();

  // Ephemeral UI state
  let ui = {
    view: "tab",            // "lock" | "tab" | "quiz" | "report"
    tab: "home",            // "home" | "mistakes" | "ledger" | "settings"
    sheet: null,            // null | "answersheet" | "appearance" | "askai"
    askAiQid: null,
    askAiLoading: false,
    askAiInput: "",
    lockError: "",
    paperCategory: "all",   // "all" | "module" | "full"
    builder: {
      subType: "ALL",
      count: 15,
      onlyUnseen: true,
      respectPoolLock: true
    },
    reportSessionId: null,
    reportFilter: "all",    // "all" | "wrong_uncertain" | "ai_diff" | "slow"
    mistakeFilter: {
      subType: "ALL",
      kind: "active",       // "active" | "wrong" | "uncertain" | "mastered"
      tag: "ALL"
    }
  };

  function loadStore() {
    const fallback = {
      prefs: {
        theme: "paper",
        fontSize: "sm",
        autoNext: false,
        hideSourceInQuiz: false,
        weights: { ...DEFAULT_WEIGHTS },
        apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiModel: "gemini-2.5-flash",
        apiKey: ""
      },
      activeQuiz: null,     // auto-saved ongoing quiz
      sessions: [],         // completed session summaries + answers
      practiced: {},        // qid -> { attempts, wrongCount, lastCorrect, lastTimeSec, lastAt }
      mistakes: {},         // qid -> { addedAt, kind: 'wrong'|'uncertain', tags: [], mastered: false, lastPick: '' }
      lockedPools: {        // "2025 国考": true
        "2025 国考": true,
        "2024 国考": true
      },
      aiChats: {}           // qid -> [{ role, content }]
    };
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      const mergedPrefs = { ...fallback.prefs, ...(parsed.prefs || {}), weights: { ...DEFAULT_WEIGHTS, ...((parsed.prefs && parsed.prefs.weights) || {}) } };
      if (!mergedPrefs.uiCompactMigrated) {
        mergedPrefs.fontSize = "sm";
        mergedPrefs.uiCompactMigrated = true;
      }
      return {
        ...fallback,
        ...parsed,
        prefs: mergedPrefs
      };
    } catch {
      return fallback;
    }
  }

  function saveStore() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch (e) {
      console.warn("Save failed:", e);
    }
  }

  function xorB64Decode(b64, key) {
    const binStr = atob(b64);
    const len = binStr.length;
    const bytes = new Uint8Array(len);
    const keyBytes = new TextEncoder().encode(key);
    const klen = keyBytes.length;
    for (let i = 0; i < len; i++) {
      bytes[i] = binStr.charCodeAt(i) ^ keyBytes[i % klen];
    }
    const jsonStr = new TextDecoder("utf-8").decode(bytes);
    return JSON.parse(jsonStr);
  }

  function tryUnlockWithCode(code) {
    const clean = String(code || "").trim();
    if (!clean) return false;
    try {
      const decoded = xorB64Decode(window.__XC_QUIZ_VAULT__, "xc-pass-" + clean);
      if (!decoded || !Array.isArray(decoded.questions)) return false;
      quizBank = decoded;
      mergeCustomPacks();
      rebuildQuestionMap();
      localStorage.setItem(UNLOCK_KEY, clean);
      return true;
    } catch {
      return false;
    }
  }

  function getReviewVault() {
    if (!reviewVault) {
      reviewVault = xorB64Decode(window.__XC_REVIEW_VAULT__, "xc-review-vault-v1");
      try {
        const customRaw = localStorage.getItem(CUSTOM_PACKS_KEY);
        if (customRaw) {
          const packs = JSON.parse(customRaw);
          for (const p of packs) {
            if (p.reviews) Object.assign(reviewVault, p.reviews);
          }
        }
      } catch {}
    }
    return reviewVault;
  }

  function mergeCustomPacks() {
    try {
      const customRaw = localStorage.getItem(CUSTOM_PACKS_KEY);
      if (!customRaw) return;
      const packs = JSON.parse(customRaw);
      const existingQ = new Set(quizBank.questions.map((q) => q.id));
      const existingP = new Set(quizBank.papers.map((p) => p.id));
      for (const pack of packs) {
        for (const q of pack.questions || []) {
          if (!existingQ.has(q.id)) {
            quizBank.questions.push(q);
            existingQ.add(q.id);
          }
        }
        for (const p of pack.papers || []) {
          if (!existingP.has(p.id)) {
            quizBank.papers.push(p);
            existingP.add(p.id);
          }
        }
      }
    } catch {}
  }

  function rebuildQuestionMap() {
    qMap = new Map();
    if (!quizBank) return;
    for (const q of quizBank.questions) {
      qMap.set(q.id, q);
    }
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.round(sec || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function poolKeyOf(q) {
    if (!q.source) return "未标注来源";
    if (!q.isRealExam) return "机构模考题池";
    return `${q.year || ""} ${q.region || q.source}`.trim();
  }

  function applyAppearance() {
    document.documentElement.setAttribute("data-theme", store.prefs.theme || "paper");
    document.documentElement.setAttribute("data-fontsize", store.prefs.fontSize || "md");
    const meta = document.getElementById("meta-theme-color");
    if (meta) {
      meta.setAttribute(
        "content",
        store.prefs.theme === "dark" ? "#161E2E" : store.prefs.theme === "light" ? "#FFFFFF" : "#FFFDF8"
      );
    }
  }

  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function toggleFullscreen() {
    const el = document.documentElement;
    if (!isFullscreen()) {
      const req = el.requestFullscreen || el.webkitRequestFullscreen;
      if (req) {
        req.call(el).catch(() => {
          alert("当前浏览器不支持网页一键全屏，可点浏览器底部菜单开启「全屏模式」，或用 Edge/Chrome「安装应用」到桌面。");
        });
      } else {
        alert("当前浏览器不支持网页一键全屏，可在浏览器菜单开启全屏或添加到主屏幕。");
      }
    } else {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) exit.call(document).catch(() => {});
    }
  }

  function shortSubType(st) {
    return String(st || "").replace(/题$/, "");
  }

  // Format stem with safe <u>...</u> and numbered blanks
  function formatStemHtml(q, pickedLetter, showInlineSource = false) {
    const safeWithU = (text) =>
      escapeHtml(text)
        .replace(/&lt;u&gt;/g, "<u>")
        .replace(/&lt;\/u&gt;/g, "</u>");

    let pickedWords = [];
    if (pickedLetter && q.subType === "逻辑填空题" && q.options[pickedLetter]) {
      pickedWords = q.options[pickedLetter].trim().split(/\s+/);
    }

    const totalBlanks = (q.stem.match(/______/g) || []).length;
    let blankIdx = 0;
    const paras = String(q.stem || "").split("\n").filter(Boolean);

    const htmlParas = paras.map((p, pIdx) => {
      let line = safeWithU(p);
      line = line.replace(/______/g, () => {
        blankIdx += 1;
        const word = pickedWords.length === totalBlanks ? pickedWords[blankIdx - 1] : "";
        const numBadge = totalBlanks > 1 ? `${ circledNum(blankIdx) }` : "";
        if (word) {
          return `<span class="blank-slot filled">${numBadge} ${escapeHtml(word)}</span>`;
        }
        return `<span class="blank-slot">${numBadge || "______"}</span>`;
      });
      if (pIdx === 0 && showInlineSource && q.source) {
        const aiDot = q.hasAiSolve ? "🤖 " : "";
        line = `<span class="stem-source-inline">${aiDot}（${escapeHtml(q.source)}）</span>` + line;
      }
      const isOrder = /^[①②③④⑤⑥⑦⑧]/.test(p.trim());
      return `<p class="stem-para${isOrder ? " order-item" : ""}">${line}</p>`;
    });

    if (q.image) {
      htmlParas.unshift(`<img src="${escapeHtml(q.image)}" class="stem-img" data-zoom="${escapeHtml(q.image)}" alt="题目图" />`);
    }
    if (q.prompt) {
      htmlParas.push(`<p class="stem-prompt">${safeWithU(q.prompt)}</p>`);
    }
    return htmlParas.join("");
  }

  function circledNum(n) {
    const map = ["①", "②", "③", "④", "⑤", "⑥"];
    return map[n - 1] || `(${n})`;
  }

  function formatOptionHtml(q, optText) {
    if (q.subType === "逻辑填空题") {
      const words = String(optText || "").trim().split(/\s+/);
      if (words.length > 1) {
        return `<span class="opt-words opt-text">${words
          .map((w, i) => `<span class="opt-word-chip"><span class="opt-word-idx">${circledNum(i + 1)}</span>${escapeHtml(w)}</span>`)
          .join("")}</span>`;
      }
    }
    return `<span class="opt-text">${escapeHtml(optText)}</span>`;
  }

  // Quiz Lifecycle
  function startQuizSession({ title, paperId = null, mode = "module", targetSec = 50, questionIds }) {
    if (!questionIds || !questionIds.length) {
      alert("当前筛选条件下没有可用题目，请调整题型或解除封存过滤。");
      return;
    }
    const perQ = {};
    for (const qid of questionIds) {
      perQ[qid] = { pick: "", uncertain: false, eliminated: [], timeSec: 0 };
    }
    store.activeQuiz = {
      id: "sess-" + Date.now(),
      title,
      paperId,
      mode,
      targetSec,
      questionIds,
      currentIndex: 0,
      totalSec: 0,
      paused: false,
      startedAt: new Date().toISOString(),
      perQ
    };
    saveStore();
    ui.view = "quiz";
    ui.sheet = null;
    ensureTimer();
    render();
    window.scrollTo(0, 0);
  }

  function ensureTimer() {
    if (timerHandle) clearInterval(timerHandle);
    timerHandle = setInterval(() => {
      if (ui.view !== "quiz" || !store.activeQuiz || store.activeQuiz.paused || document.hidden) {
        return;
      }
      const aq = store.activeQuiz;
      const curQid = aq.questionIds[aq.currentIndex];
      aq.totalSec += 1;
      if (curQid && aq.perQ[curQid]) {
        aq.perQ[curQid].timeSec += 1;
      }
      if (aq.totalSec % 5 === 0) saveStore();
      updateLiveTimersDom();
    }, 1000);
  }

  function updateLiveTimersDom() {
    const aq = store.activeQuiz;
    if (!aq) return;
    const qEl = document.getElementById("live-q-timer");
    if (qEl && !aq.paused) {
      const curQid = aq.questionIds[aq.currentIndex];
      const qSec = (aq.perQ[curQid] && aq.perQ[curQid].timeSec) || 0;
      qEl.textContent = `⏱${formatDuration(aq.totalSec)}·${qSec}s`;
      qEl.className = "q-timer" + (qSec > aq.targetSec * 1.5 ? " over" : qSec > aq.targetSec ? " warn" : "");
    }
  }

  function submitActiveQuiz() {
    const aq = store.activeQuiz;
    if (!aq) return;
    const unanswered = aq.questionIds.filter((id) => !aq.perQ[id].pick).length;
    if (unanswered > 0) {
      if (!confirm(`还有 ${unanswered} 道题未作答，确定现在交卷算分吗？`)) return;
    }

    const vault = getReviewVault();
    let correctCount = 0;
    let aiCount = 0;
    let aiCorrectCount = 0;
    let beatAiCount = 0;
    let aiDiffCount = 0;
    let uncertainRightCount = 0;
    let weightedEarned = 0;
    let weightedMax = 0;

    const nowIso = new Date().toISOString();

    for (const qid of aq.questionIds) {
      const q = qMap.get(qid);
      const rev = vault[qid];
      const rec = aq.perQ[qid];
      if (!q || !rev) continue;

      const isRight = rec.pick === rev.answer;
      if (isRight) correctCount += 1;
      if (isRight && rec.uncertain) uncertainRightCount += 1;

      const w = store.prefs.weights[q.module] || 0.8;
      weightedMax += w;
      if (isRight) weightedEarned += w;

      if (rev.hasAiSolve && rev.aiAnswer) {
        aiCount += 1;
        const aiRight = rev.aiAnswer === rev.answer;
        if (aiRight) aiCorrectCount += 1;
        else aiDiffCount += 1;
        if (isRight && !aiRight) beatAiCount += 1;
      }

      // Update practiced ledger
      const prev = store.practiced[qid] || { attempts: 0, wrongCount: 0 };
      store.practiced[qid] = {
        attempts: prev.attempts + 1,
        wrongCount: prev.wrongCount + (isRight ? 0 : 1),
        lastCorrect: isRight,
        lastTimeSec: rec.timeSec,
        lastAt: nowIso
      };

      // Auto-archive into Mistake Book if wrong OR marked uncertain
      if (!isRight || rec.uncertain) {
        const existingM = store.mistakes[qid];
        const autoTags = existingM ? [...existingM.tags] : [];
        if (rec.timeSec > aq.targetSec * 1.5 && !autoTags.includes("纠结超时")) {
          autoTags.push("纠结超时");
        }
        store.mistakes[qid] = {
          addedAt: nowIso,
          kind: !isRight ? "wrong" : "uncertain",
          tags: autoTags,
          mastered: false,
          lastPick: rec.pick || "未答",
          lastTimeSec: rec.timeSec
        };
      } else if (store.mistakes[qid]) {
        // Answered confidently & correctly on a previous mistake
        store.mistakes[qid].lastPick = rec.pick;
      }
    }

    const total = aq.questionIds.length;
    const accuracyScore = Math.round((correctCount / total) * 100);
    const displayScore = aq.mode === "full" ? Number(weightedEarned.toFixed(1)) : accuracyScore;

    const sessionRecord = {
      id: aq.id,
      title: aq.title,
      paperId: aq.paperId,
      mode: aq.mode,
      targetSec: aq.targetSec,
      finishedAt: nowIso,
      totalSec: aq.totalSec,
      total,
      correctCount,
      displayScore,
      weightedEarned: Number(weightedEarned.toFixed(1)),
      weightedMax: Number(weightedMax.toFixed(1)),
      hasAiPk: aiCount > 0,
      aiCount,
      aiCorrectCount,
      aiScore: aiCount > 0 ? Math.round((aiCorrectCount / aiCount) * 100) : null,
      beatAiCount,
      aiDiffCount,
      uncertainRightCount,
      questionIds: aq.questionIds,
      perQ: aq.perQ
    };

    store.sessions.unshift(sessionRecord);
    if (store.sessions.length > 60) store.sessions.length = 60;
    store.activeQuiz = null;
    saveStore();

    ui.reportSessionId = sessionRecord.id;
    ui.reportFilter = "all";
    ui.view = "report";
    ui.sheet = null;
    render();
    window.scrollTo(0, 0);
  }

  // Views Rendering
  function render() {
    applyAppearance();
    const root = document.getElementById("app");
    if (!quizBank) {
      root.innerHTML = renderLockScreen();
      bindEvents();
      return;
    }

    if (ui.view === "quiz" && store.activeQuiz) {
      root.innerHTML = renderQuizView();
    } else if (ui.view === "report") {
      root.innerHTML = renderReportView();
    } else {
      root.innerHTML = renderMainTabsView();
    }
    bindEvents();
  }

  function renderLockScreen() {
    return `
      <div class="lock-screen">
        <div class="lock-card">
          <img src="./icons/icon.svg" alt="行测陪练" class="lock-logo" />
          <h1 style="font-size:20px;margin:0 0 6px;">行测 AI 陪练舱</h1>
          <p class="muted-note" style="margin:0;">个人真题私密题库 · 解锁后本机自动免输</p>
          <form id="unlock-form">
            <input id="unlock-input" type="password" inputmode="numeric" placeholder="输入访问口令" class="lock-input" autocomplete="off" />
            ${ui.lockError ? `<p style="color:var(--danger);font-size:13px;margin:0 0 10px;">${escapeHtml(ui.lockError)}</p>` : ""}
            <button type="submit" class="btn btn-primary btn-block">解锁进入刷题</button>
          </form>
          <p class="muted-note" style="margin:14px 0 0;font-size:12px;">提示：手机浏览器打开后可「添加到主屏幕」离线刷题</p>
        </div>
      </div>
    `;
  }

  function renderMainTabsView() {
    let bodyHtml = "";
    if (ui.tab === "home") bodyHtml = renderHomeTab();
    else if (ui.tab === "mistakes") bodyHtml = renderMistakesTab();
    else if (ui.tab === "ledger") bodyHtml = renderLedgerTab();
    else if (ui.tab === "settings") bodyHtml = renderSettingsTab();

    const activeMistakesCount = Object.values(store.mistakes).filter((m) => !m.mastered).length;

    return `
      <header class="top-bar">
        <div class="brand-title">
          <span class="brand-dot"></span>
          <span>行测 AI 陪练</span>
        </div>
        <div style="display:flex;gap:5px;">
          <button class="icon-chip ${isFullscreen() ? "active" : ""}" data-action="toggle-fullscreen">${isFullscreen() ? "↙ 退出全屏" : "⛶ 全屏去栏"}</button>
          <button class="icon-chip" data-action="open-sheet" data-sheet="appearance">Aa 字号</button>
        </div>
      </header>
      <main class="page-body">
        ${bodyHtml}
      </main>
      <nav class="tab-bar">
        <button class="tab-btn ${ui.tab === "home" ? "active" : ""}" data-action="switch-tab" data-tab="home">
          <span class="tab-icon">📝</span><span>刷题</span>
        </button>
        <button class="tab-btn ${ui.tab === "mistakes" ? "active" : ""}" data-action="switch-tab" data-tab="mistakes">
          <span class="tab-icon">📌</span><span>错题本${activeMistakesCount ? `(${activeMistakesCount})` : ""}</span>
        </button>
        <button class="tab-btn ${ui.tab === "ledger" ? "active" : ""}" data-action="switch-tab" data-tab="ledger">
          <span class="tab-icon">🛡️</span><span>防重台账</span>
        </button>
        <button class="tab-btn ${ui.tab === "settings" ? "active" : ""}" data-action="switch-tab" data-tab="settings">
          <span class="tab-icon">⚙️</span><span>设置</span>
        </button>
      </nav>
      ${ui.sheet === "appearance" ? renderAppearanceSheet() : ""}
    `;
  }

  function renderHomeTab() {
    const practicedIds = Object.keys(store.practiced);
    const totalDone = practicedIds.length;
    const totalRight = practicedIds.filter((id) => store.practiced[id].lastCorrect).length;
    const acc = totalDone ? Math.round((totalRight / totalDone) * 100) + "%" : "--";

    const aq = store.activeQuiz;
    const resumeHtml = aq
      ? `
      <div class="card" style="border-color:var(--accent);">
        <div class="tags-row" style="margin-bottom:6px;">
          <span class="badge badge-accent">⏸ 未完成练习</span>
          <span class="badge">进度 ${Object.values(aq.perQ).filter((x) => x.pick).length}/${aq.questionIds.length}</span>
          <span class="badge">已用时 ${formatDuration(aq.totalSec)}</span>
        </div>
        <h3 class="card-title">${escapeHtml(aq.title)}</h3>
        <div style="display:flex;gap:8px;margin-top:10px;">
          <button class="btn btn-accent" style="flex:1;" data-action="resume-quiz">继续作答</button>
          <button class="btn btn-outline btn-sm" data-action="discard-quiz">放弃</button>
        </div>
      </div>`
      : "";

    const trialPaper = quizBank.papers[0];
    const lastTrialSess = store.sessions.find((s) => s.paperId === trialPaper.id);

    const otherPapers = quizBank.papers.slice(1).filter((p) => {
      if (ui.paperCategory === "all") return true;
      return (p.mode || "module") === ui.paperCategory;
    });

    const lockedPoolCount = Object.values(store.lockedPools).filter(Boolean).length;

    return `
      ${resumeHtml}

      <div class="stats-grid">
        <div class="stat-box">
          <div class="stat-num">${totalDone}<span style="font-size:12px;font-weight:500;color:var(--text-muted);">/${quizBank.questions.length}</span></div>
          <div class="stat-label">已刷题数</div>
        </div>
        <div class="stat-box">
          <div class="stat-num">${acc}</div>
          <div class="stat-label">近期正确率</div>
        </div>
        <div class="stat-box">
          <div class="stat-num">${store.sessions.length}</div>
          <div class="stat-label">完成套卷</div>
        </div>
      </div>

      <!-- Featured AI Blind-Solved Trial Set -->
      <div class="card card-featured">
        <div class="tags-row">
          <span class="badge badge-primary">🤖 AI 已独立盲做</span>
          <span class="badge badge-accent">防剧透封存</span>
          <span class="badge">${trialPaper.questionIds.length} 题 · 建议 ${trialPaper.recommendedMinutes} 分钟</span>
        </div>
        <h2 class="card-title">${escapeHtml(trialPaper.title)}</h2>
        <p class="card-sub">${escapeHtml(trialPaper.subtitle)}</p>
        ${
          lastTrialSess
            ? `<div class="muted-note" style="margin-bottom:10px;">上次战绩：你 <b>${lastTrialSess.displayScore}分</b> vs AI 盲做 <b>${lastTrialSess.aiScore}分</b></div>`
            : ""
        }
        <div style="display:flex;gap:8px;">
          <button class="btn btn-primary" style="flex:1;" data-action="start-paper" data-paper="${trialPaper.id}">
            ${lastTrialSess ? "再刷一次同场 PK" : "开始人机同场挑战"}
          </button>
          ${
            lastTrialSess
              ? `<button class="btn btn-outline" data-action="open-report" data-session="${lastTrialSess.id}">看报告</button>`
              : ""
          }
        </div>
      </div>

      <!-- Custom Commute Quick Practice Builder -->
      <div class="card">
        <h3 class="card-title">⚡ 通勤自由组卷（支持防剧透过滤）</h3>
        <p class="card-sub">按题型与时长随手抽题，自动避开你封存的整套模考真题年份</p>
        <div class="muted-note" style="margin-bottom:5px;">选择题型：</div>
        <div class="pill-group">
          ${[
            ["ALL", "全部言语"],
            ["中心理解题", "中心理解"],
            ["逻辑填空题", "逻辑填空"],
            ["EXPR", "语句表达(排序/填空/接语)"],
            ["DETAIL", "细节/标题/词句"]
          ]
            .map(
              ([val, label]) =>
                `<button class="pill ${ui.builder.subType === val ? "active" : ""}" data-action="set-builder-subtype" data-val="${val}">${label}</button>`
            )
            .join("")}
        </div>
        <div class="muted-note" style="margin-bottom:5px;">单次题量：</div>
        <div class="pill-group">
          ${[
            [10, "10题 · 约8分钟"],
            [15, "15题 · 约13分钟"],
            [20, "20题 · 半套"],
            [40, "40题 · 模块全真"]
          ]
            .map(
              ([cnt, label]) =>
                `<button class="pill ${ui.builder.count === cnt ? "active" : ""}" data-action="set-builder-count" data-val="${cnt}">${label}</button>`
            )
            .join("")}
        </div>
        <label class="switch-row">
          <span>优先抽取未做过的新题</span>
          <input type="checkbox" class="toggle-input" data-action="toggle-builder-unseen" ${ui.builder.onlyUnseen ? "checked" : ""} />
        </label>
        <label class="switch-row">
          <span>🛡️ 跳过模考封存池真题（已封存 ${lockedPoolCount} 个来源）</span>
          <input type="checkbox" class="toggle-input" data-action="toggle-builder-pool" ${ui.builder.respectPoolLock ? "checked" : ""} />
        </label>
        <button class="btn btn-subtle btn-block" style="margin-top:8px;font-weight:700;color:var(--primary);" data-action="start-custom">
          立即组卷开刷
        </button>
      </div>

      <!-- Remaining 0-Token Practice Papers & Full Exam Slot -->
      <div class="card">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
          <h3 class="card-title" style="margin:0;">📚 套卷列表（含整套卷扩展槽）</h3>
          <div style="display:flex;gap:5px;">
            <button class="pill ${ui.paperCategory === "all" ? "active" : ""}" style="padding:4px 9px;font-size:12px;" data-action="set-paper-cat" data-val="all">全部</button>
            <button class="pill ${ui.paperCategory === "module" ? "active" : ""}" style="padding:4px 9px;font-size:12px;" data-action="set-paper-cat" data-val="module">模块卷</button>
            <button class="pill ${ui.paperCategory === "full" ? "active" : ""}" style="padding:4px 9px;font-size:12px;" data-action="set-paper-cat" data-val="full">整套卷</button>
          </div>
        </div>
        ${
          otherPapers.length === 0
            ? `<div class="muted-note" style="padding:14px 0;text-align:center;">暂无整套真题卷，后续把整套真题 PDF 放入日常目录或在「设置」导入题包即可自动出现。</div>`
            : otherPapers
                .map((p) => {
                  const lastS = store.sessions.find((s) => s.paperId === p.id);
                  return `
                  <div style="padding:12px 0;border-top:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;gap:10px;">
                    <div style="min-width:0;">
                      <div style="font-weight:700;font-size:14.5px;margin-bottom:3px;">${escapeHtml(p.title)}</div>
                      <div class="muted-note" style="font-size:12px;">
                        ${p.questionIds.length}题 · ${p.hasAiPk ? "🤖 AI已盲做" : "原书解析(0 Token)"}
                        ${lastS ? ` · 上次 <b>${lastS.displayScore}分</b>` : ""}
                      </div>
                    </div>
                    <div style="display:flex;gap:6px;flex-shrink:0;">
                      ${lastS ? `<button class="btn btn-outline btn-sm" data-action="open-report" data-session="${lastS.id}">报告</button>` : ""}
                      <button class="btn btn-subtle btn-sm" style="color:var(--primary);" data-action="start-paper" data-paper="${p.id}">${lastS ? "重刷" : "开刷"}</button>
                    </div>
                  </div>`;
                })
                .join("")
        }
      </div>

      ${
        store.sessions.length > 0
          ? `
        <div class="card">
          <h3 class="card-title">📊 最近练习记录</h3>
          ${store.sessions
            .slice(0, 6)
            .map(
              (s) => `
            <div style="padding:10px 0;border-top:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;">
              <div>
                <div style="font-weight:600;font-size:14px;">${escapeHtml(s.title)}</div>
                <div class="muted-note" style="font-size:12px;">
                  答对 ${s.correctCount}/${s.total} · 用时 ${formatDuration(s.totalSec)}
                  ${s.hasAiPk ? ` · AI ${s.aiScore}分` : ""}
                </div>
              </div>
              <button class="btn btn-outline btn-sm" data-action="open-report" data-session="${s.id}">查看解析</button>
            </div>`
            )
            .join("")}
        </div>`
          : ""
      }
    `;
  }

  function renderQuizView() {
    const aq = store.activeQuiz;
    const total = aq.questionIds.length;
    const idx = aq.currentIndex;
    const qid = aq.questionIds[idx];
    const q = qMap.get(qid);
    const rec = aq.perQ[qid];
    const pct = Math.round(((idx + 1) / total) * 100);
    const qSec = rec.timeSec || 0;
    const qTimerCls = qSec > aq.targetSec * 1.5 ? "over" : qSec > aq.targetSec ? "warn" : "";

    return `
      <header class="quiz-topbar">
        <div class="quiz-header-row">
          <div class="quiz-title-compact">
            <button class="icon-chip" data-action="exit-quiz">‹ 退出</button>
            <span>${idx + 1}/${total} ${escapeHtml(shortSubType(q.subType))}</span>
          </div>
          <div style="display:flex;align-items:center;gap:4px;">
            <button id="live-q-timer" class="q-timer ${qTimerCls}" title="点击暂停/继续" data-action="toggle-pause">
              ${aq.paused ? "▶继续" : `⏱${formatDuration(aq.totalSec)}·${qSec}s`}
            </button>
            <button class="icon-chip ${isFullscreen() ? "active" : ""}" title="全屏隐藏浏览器栏" data-action="toggle-fullscreen">${isFullscreen() ? "↙" : "⛶"}</button>
            <button class="icon-chip" data-action="open-sheet" data-sheet="appearance">Aa</button>
            <button class="icon-chip" data-action="open-sheet" data-sheet="answersheet">卡</button>
          </div>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${pct}%;"></div></div>
      </header>

      <main class="page-body quiz-body">
        ${
          aq.paused
            ? `<div class="card" style="text-align:center;padding:30px 14px;">
                <h3 class="card-title">⏸ 计时已暂停</h3>
                <p class="card-sub">临时接电话或下地铁不计入单题耗时</p>
                <button class="btn btn-primary" data-action="toggle-pause">▶ 继续做题</button>
              </div>`
            : `
          <div class="stem-box">
            ${formatStemHtml(q, rec.pick, !store.prefs.hideSourceInQuiz)}
          </div>

          <div class="options-list">
            ${["A", "B", "C", "D"]
              .map((letter) => {
                const isSelected = rec.pick === letter;
                const isElim = rec.eliminated.includes(letter);
                return `
                <div class="option-row ${isSelected ? "selected" : ""} ${isElim ? "eliminated" : ""}">
                  <button class="option-main" data-action="pick-option" data-opt="${letter}">
                    <span class="opt-letter">${letter}</span>
                    ${formatOptionHtml(q, q.options[letter])}
                  </button>
                  <button class="opt-elim-btn" title="排除该干扰项" data-action="elim-option" data-opt="${letter}">
                    ${isElim ? "↩" : "✕"}
                  </button>
                </div>`;
              })
              .join("")}
          </div>
        `
        }
      </main>

      <footer class="quiz-footer">
        <button class="btn btn-outline" data-action="prev-q" ${idx === 0 ? "disabled style='opacity:0.4'" : ""}>上一题</button>
        <button class="btn btn-outline btn-uncertain ${rec.uncertain ? "active" : ""}" data-action="toggle-uncertain">
          ${rec.uncertain ? "🤔 已标记" : "🤔 拿不准"}
        </button>
        ${
          idx < total - 1
            ? `<button class="btn btn-primary" data-action="next-q">下一题</button>`
            : `<button class="btn btn-accent" data-action="submit-quiz">交卷看分</button>`
        }
      </footer>

      ${ui.sheet === "answersheet" ? renderAnswerSheetModal(aq) : ""}
      ${ui.sheet === "appearance" ? renderAppearanceSheet() : ""}
    `;
  }

  function renderAnswerSheetModal(aq) {
    const doneCount = aq.questionIds.filter((id) => aq.perQ[id].pick).length;
    const flagCount = aq.questionIds.filter((id) => aq.perQ[id].uncertain).length;
    return `
      <div class="sheet-backdrop" data-action="close-sheet-backdrop">
        <div class="sheet-panel">
          <div class="sheet-header">
            <div>
              <strong style="font-size:16px;">答题卡</strong>
              <span class="muted-note" style="margin-left:8px;">已答 ${doneCount}/${aq.questionIds.length} · 拿不准 ${flagCount}</span>
            </div>
            <button class="btn btn-subtle btn-sm" data-action="close-sheet">关闭</button>
          </div>
          <div class="sheet-grid">
            ${aq.questionIds
              .map((qid, i) => {
                const r = aq.perQ[qid];
                return `
                <button class="sheet-cell ${r.pick ? "done" : ""} ${i === aq.currentIndex ? "current" : ""}" data-action="jump-q" data-idx="${i}">
                  ${i + 1}${r.pick ? `<small style="font-size:11px;margin-left:2px;">${r.pick}</small>` : ""}
                  ${r.uncertain ? `<span class="flag-dot">🤔</span>` : ""}
                </button>`;
              })
              .join("")}
          </div>
          <button class="btn btn-accent btn-block" data-action="submit-quiz">立即交卷并解锁解析</button>
        </div>
      </div>
    `;
  }

  function renderAppearanceSheet() {
    return `
      <div class="sheet-backdrop" data-action="close-sheet-backdrop">
        <div class="sheet-panel">
          <div class="sheet-header">
            <strong style="font-size:16px;">阅读与刷题手感</strong>
            <button class="btn btn-subtle btn-sm" data-action="close-sheet">完成</button>
          </div>
          <div class="muted-note" style="margin-bottom:6px;">背景主题：</div>
          <div class="pill-group">
            ${[
              ["paper", "📜 羊皮护眼"],
              ["light", "☀️ 清爽浅色"],
              ["dark", "🌙 深夜暗色"]
            ]
              .map(
                ([k, label]) =>
                  `<button class="pill ${store.prefs.theme === k ? "active" : ""}" data-action="set-theme" data-val="${k}">${label}</button>`
              )
              .join("")}
          </div>
          <div class="muted-note" style="margin-bottom:6px;">题干字号（若系统放大显示建议选超紧凑/紧凑）：</div>
          <div class="pill-group">
            ${[
              ["xs", "超紧凑"],
              ["sm", "紧凑(推荐)"],
              ["md", "标准"],
              ["lg", "大字"]
            ]
              .map(
                ([k, label]) =>
                  `<button class="pill ${store.prefs.fontSize === k ? "active" : ""}" data-action="set-fontsize" data-val="${k}">${label}</button>`
              )
              .join("")}
          </div>
          <label class="switch-row">
            <span>点选答案后自动跳下一题（单手快刷）</span>
            <input type="checkbox" class="toggle-input" data-action="toggle-autonext" ${store.prefs.autoNext ? "checked" : ""} />
          </label>
          <label class="switch-row">
            <span>做题时隐藏题目年份与省份标签</span>
            <input type="checkbox" class="toggle-input" data-action="toggle-hidesource" ${store.prefs.hideSourceInQuiz ? "checked" : ""} />
          </label>
        </div>
      </div>
    `;
  }

  function renderReportView() {
    const sess = store.sessions.find((s) => s.id === ui.reportSessionId) || store.sessions[0];
    if (!sess) {
      ui.view = "tab";
      return renderMainTabsView();
    }

    const vault = getReviewVault();
    const avgSec = Math.round(sess.totalSec / Math.max(1, sess.total));
    const slowWrong = sess.questionIds.filter((qid) => {
      const r = sess.perQ[qid];
      const rev = vault[qid];
      return r && rev && r.timeSec > sess.targetSec * 1.3 && r.pick !== rev.answer;
    });

    const filteredIds = sess.questionIds.filter((qid) => {
      const r = sess.perQ[qid];
      const rev = vault[qid];
      if (!r || !rev) return false;
      if (ui.reportFilter === "wrong_uncertain") return r.pick !== rev.answer || r.uncertain;
      if (ui.reportFilter === "ai_diff") return rev.hasAiSolve && rev.aiAnswer && rev.aiAnswer !== rev.answer;
      if (ui.reportFilter === "slow") return r.timeSec > sess.targetSec;
      return true;
    });

    return `
      <header class="top-bar">
        <button class="btn btn-subtle btn-sm" data-action="back-home">← 返回主页</button>
        <strong style="font-size:15px;">交卷复盘报告</strong>
        <button class="btn btn-subtle btn-sm" data-action="open-sheet" data-sheet="appearance">Aa</button>
      </header>

      <main class="page-body" style="padding-bottom:36px;">
        <div class="pk-hero">
          <div style="font-size:13px;opacity:0.86;">${escapeHtml(sess.title)}</div>
          ${
            sess.hasAiPk
              ? `
            <div class="pk-scores">
              <div>
                <div style="font-size:12px;opacity:0.8;">🧑 你的得分</div>
                <div class="pk-big">${sess.displayScore}</div>
                <div style="font-size:12px;opacity:0.85;">对 ${sess.correctCount}/${sess.total}</div>
              </div>
              <div class="pk-vs">人机 PK</div>
              <div>
                <div style="font-size:12px;opacity:0.8;">🤖 AI 盲做</div>
                <div class="pk-big" style="color:#FBBF24;">${sess.aiScore}</div>
                <div style="font-size:12px;opacity:0.85;">对 ${sess.aiCorrectCount}/${sess.aiCount}</div>
              </div>
            </div>
            <div class="pk-metrics">
              <span class="pk-chip">🏆 你击败 AI：${sess.beatAiCount} 题</span>
              <span class="pk-chip">⚡ 人机分歧高危题：${sess.aiDiffCount} 题</span>
              <span class="pk-chip">🤔 拿不准蒙对：${sess.uncertainRightCount} 题</span>
            </div>`
              : `
            <div style="margin:12px 0 6px;">
              <span class="pk-big">${sess.displayScore}</span>
              <span style="font-size:14px;opacity:0.9;"> 分（答对 ${sess.correctCount} / ${sess.total} 题）</span>
            </div>
            <div class="pk-metrics">
              <span class="pk-chip">🤔 拿不准蒙对：${sess.uncertainRightCount} 题</span>
              <span class="pk-chip">⚖️ 按权重折算：${sess.weightedEarned} / ${sess.weightedMax} 分</span>
            </div>`
          }
        </div>

        <!-- Time & Pacing Diagnosis -->
        <div class="card">
          <h3 class="card-title">⏱️ 行测时间与性价比诊断</h3>
          <div style="display:flex;justify-content:space-between;font-size:13.5px;margin-bottom:6px;">
            <span>总耗时：<b>${formatDuration(sess.totalSec)}</b></span>
            <span>平均每题：<b style="color:${avgSec > sess.targetSec ? "var(--danger)" : "var(--success)"};">${avgSec} 秒</b>（建议 ≤${sess.targetSec}s）</span>
          </div>
          ${
            slowWrong.length > 0
              ? `<div class="callout callout-trap" style="margin-top:6px;">
                  <b>🔴 死磕伤分预警：</b>你有 <b>${slowWrong.length}</b> 道题耗时超标却仍做错（题号：${slowWrong
                  .map((id) => sess.questionIds.indexOf(id) + 1)
                  .join("、")}）。考场上遇到纠结二选一超过 65 秒建议果断标记并跳过！
                </div>`
              : `<div class="muted-note">节奏很稳，没有出现严重超时死磕还丢分的题目。</div>`
          }
        </div>

        <!-- Filter Bar -->
        <div class="pill-group" style="position:sticky;top:54px;z-index:20;background:var(--bg);padding:6px 0;">
          <button class="pill ${ui.reportFilter === "all" ? "active" : ""}" data-action="set-report-filter" data-val="all">全部(${sess.total})</button>
          <button class="pill ${ui.reportFilter === "wrong_uncertain" ? "active" : ""}" data-action="set-report-filter" data-val="wrong_uncertain">错题+拿不准</button>
          ${sess.hasAiPk ? `<button class="pill ${ui.reportFilter === "ai_diff" ? "active" : ""}" data-action="set-report-filter" data-val="ai_diff">⚡ 人机分歧(${sess.aiDiffCount})</button>` : ""}
          <button class="pill ${ui.reportFilter === "slow" ? "active" : ""}" data-action="set-report-filter" data-val="slow">超时题</button>
        </div>

        ${
          filteredIds.length === 0
            ? `<div class="card" style="text-align:center;color:var(--text-secondary);">该筛选下没有题目 🎉</div>`
            : filteredIds.map((qid) => renderQuestionReviewCard(qid, sess.questionIds.indexOf(qid) + 1, sess.perQ[qid], sess.targetSec)).join("")
        }
      </main>
      ${ui.sheet === "appearance" ? renderAppearanceSheet() : ""}
      ${ui.sheet === "askai" ? renderAskAiSheet() : ""}
    `;
  }

  function renderQuestionReviewCard(qid, displayNum, rec, targetSec = 50) {
    const q = qMap.get(qid);
    const rev = getReviewVault()[qid];
    if (!q || !rev) return "";

    const userPick = (rec && rec.pick) || "";
    const isRight = userPick === rev.answer;
    const qSec = (rec && rec.timeSec) || 0;
    const mistakeEntry = store.mistakes[qid];
    const currentTags = (mistakeEntry && mistakeEntry.tags) || [];

    const userWrongOptionNote = !isRight && userPick && rev.optionNotes && rev.optionNotes[userPick];
    const aiDisagreesWithRef = rev.hasAiSolve && rev.aiAnswer && rev.aiAnswer !== rev.answer;
    const userBeatAi = isRight && aiDisagreesWithRef;

    return `
      <div class="card">
        <div class="tags-row" style="justify-content:space-between;">
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <span class="badge ${isRight ? "badge-success" : "badge-danger"}">
              #${displayNum} ${isRight ? "✅ 答对" : "❌ 答错"}
            </span>
            <span class="badge">${escapeHtml(q.subType)}</span>
            ${q.source ? `<span class="badge">${escapeHtml(q.source)}</span>` : ""}
            ${rec && rec.uncertain ? `<span class="badge badge-accent">🤔 拿不准</span>` : ""}
            ${userBeatAi ? `<span class="badge badge-primary">🏆 你赢了AI</span>` : ""}
          </div>
          <span class="badge ${qSec > targetSec * 1.3 ? "badge-danger" : qSec > targetSec ? "badge-accent" : ""}">${qSec}s</span>
        </div>

        <div class="stem-box" style="font-size:15px;">
          ${formatStemHtml(q, rev.answer)}
        </div>

        <div style="margin-bottom:10px;">
          ${["A", "B", "C", "D"]
            .map((letter) => {
              const isAns = rev.answer === letter;
              const isUserWrong = !isRight && userPick === letter;
              const isAiPick = rev.hasAiSolve && rev.aiAnswer === letter;
              return `
              <div class="review-opt ${isAns ? "is-correct" : ""} ${isUserWrong ? "is-wrong-pick" : ""}">
                <div><b>${letter}.</b> ${escapeHtml(q.options[letter])}</div>
                <div style="display:flex;gap:4px;flex-shrink:0;font-size:11.5px;">
                  ${isAns ? `<span class="badge badge-success">正解</span>` : ""}
                  ${userPick === letter ? `<span class="badge ${isRight ? "badge-success" : "badge-danger"}">你选</span>` : ""}
                  ${isAiPick ? `<span class="badge badge-primary">🤖 AI选</span>` : ""}
                </div>
              </div>`;
            })
            .join("")}
        </div>

        <div style="font-size:13px;color:var(--text-secondary);margin-bottom:6px;">
          你的答案：<b>${userPick || "未作答"}</b> ｜ 参考答案：<b style="color:var(--success);">${rev.answer}</b>
          ${
            rev.hasAiSolve
              ? ` ｜ 🤖 AI盲做：<b>${rev.aiAnswer}</b>（${rev.aiConfidence === "high" ? "高把握" : "二选一犹豫"}）`
              : ""
          }
        </div>

        ${
          userWrongOptionNote
            ? `<div class="callout callout-trap">
                <div class="callout-title">🎯 直击你选 ${userPick} 项的踩坑原因</div>
                <div>${escapeHtml(userWrongOptionNote)}</div>
              </div>`
            : ""
        }

        ${
          rev.hasAiSolve && !aiDisagreesWithRef
            ? `<div class="callout callout-ai">
                <div class="callout-title">🤖 AI 考场 30 秒速解 & 避坑</div>
                <div><b>速解抓手：</b>${escapeHtml(rev.aiQuickTip)}</div>
                <div style="margin-top:4px;"><b>干扰项预警：</b>${escapeHtml(rev.aiTrapNote)}</div>
              </div>`
            : ""
        }

        ${
          aiDisagreesWithRef
            ? `<div class="callout callout-warn">
                <div class="callout-title">⚡ 人机分歧高危题（AI 盲做误选 ${rev.aiAnswer}，参考答案为 ${rev.answer}）</div>
                <div><b>为什么这道题极易翻车：</b>AI 盲做时处于“二选一犹豫”，当时思路为：${escapeHtml(rev.aiQuickTip)}</div>
                <div style="margin-top:4px;"><b>📌 考场纠偏结论：</b>请以原书参考答案 <b>${rev.answer}</b> 为准（详见下方原书辨析），重点体会命题人设下的强干扰陷阱！</div>
              </div>`
            : ""
        }

        <div class="callout callout-ref">
          <div class="callout-title">📖 原书逐项精析</div>
          <div>${escapeHtml(rev.explanation)}</div>
          ${rev.articleOrigin ? `<div class="muted-note" style="margin-top:6px;">出处：${escapeHtml(rev.articleOrigin)}</div>` : ""}
        </div>

        <!-- Error Tagging & Follow-up Ask AI -->
        <div style="margin-top:11px;padding-top:10px;border-top:1px dashed var(--border);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
            <span class="muted-note">🏷️ 归档错因标签（自动进错题本）：</span>
            <button class="btn btn-subtle btn-sm" style="color:var(--primary);" data-action="open-ask-ai" data-qid="${qid}">💬 追问解析</button>
          </div>
          <div class="pill-group" style="margin-bottom:0;">
            ${ERROR_TAGS.map(
              (tag) =>
                `<button class="pill ${currentTags.includes(tag) ? "active" : ""}" style="padding:4px 9px;font-size:12px;" data-action="toggle-err-tag" data-qid="${qid}" data-tag="${tag}">${tag}</button>`
            ).join("")}
          </div>
        </div>
      </div>
    `;
  }

  function renderMistakesTab() {
    const allIds = Object.keys(store.mistakes).filter((id) => qMap.has(id));
    const filtered = allIds.filter((id) => {
      const m = store.mistakes[id];
      const q = qMap.get(id);
      if (ui.mistakeFilter.kind === "active" && m.mastered) return false;
      if (ui.mistakeFilter.kind === "wrong" && (m.mastered || m.kind !== "wrong")) return false;
      if (ui.mistakeFilter.kind === "uncertain" && (m.mastered || m.kind !== "uncertain")) return false;
      if (ui.mistakeFilter.kind === "mastered" && !m.mastered) return false;
      if (ui.mistakeFilter.subType !== "ALL" && q.subType !== ui.mistakeFilter.subType) return false;
      if (ui.mistakeFilter.tag !== "ALL" && !(m.tags || []).includes(ui.mistakeFilter.tag)) return false;
      return true;
    });

    return `
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
          <h3 class="card-title" style="margin:0;">📌 智能错题与拿不准本</h3>
          <span class="badge badge-primary">共 ${filtered.length} 题</span>
        </div>
        <p class="card-sub">答错题与勾选「🤔 拿不准」蒙对的题均自动收录，支持隐藏答案无痕二刷</p>
        <div class="pill-group">
          ${[
            ["active", "待攻克"],
            ["wrong", "仅错题"],
            ["uncertain", "蒙对拿不准"],
            ["mastered", "已攻克"]
          ]
            .map(
              ([k, label]) =>
                `<button class="pill ${ui.mistakeFilter.kind === k ? "active" : ""}" data-action="set-mistake-kind" data-val="${k}">${label}</button>`
            )
            .join("")}
        </div>
        <div class="pill-group">
          <button class="pill ${ui.mistakeFilter.tag === "ALL" ? "active" : ""}" style="font-size:12px;padding:4px 9px;" data-action="set-mistake-tag" data-val="ALL">全部错因</button>
          ${ERROR_TAGS.map(
            (t) =>
              `<button class="pill ${ui.mistakeFilter.tag === t ? "active" : ""}" style="font-size:12px;padding:4px 9px;" data-action="set-mistake-tag" data-val="${t}">${t}</button>`
          ).join("")}
        </div>
        <button class="btn btn-primary btn-block" data-action="redo-mistakes" ${filtered.length === 0 ? "disabled style='opacity:0.45'" : ""}>
          🔥 抽出当前筛选题目无痕重刷（${Math.min(filtered.length, 20)} 题）
        </button>
      </div>

      ${
        filtered.length === 0
          ? `<div class="card" style="text-align:center;padding:28px 16px;color:var(--text-secondary);">暂无符合筛选的错题，先去刷一套试试吧！</div>`
          : filtered
              .slice(0, 30)
              .map((qid, idx) => {
                const m = store.mistakes[qid];
                return `
                <div>
                  <div style="display:flex;justify-content:flex-end;margin-bottom:-6px;">
                    <button class="btn btn-subtle btn-sm" data-action="toggle-mastered" data-qid="${qid}">
                      ${m.mastered ? "↩ 移回待攻克" : "✓ 标记已攻克"}
                    </button>
                  </div>
                  ${renderQuestionReviewCard(qid, idx + 1, { pick: m.lastPick, uncertain: m.kind === "uncertain", timeSec: m.lastTimeSec || 0 })}
                </div>`;
              })
              .join("")
      }
      ${ui.sheet === "askai" ? renderAskAiSheet() : ""}
    `;
  }

  function renderLedgerTab() {
    // Group questions by year + region source pool
    const pools = {};
    for (const q of quizBank.questions) {
      const pk = poolKeyOf(q);
      if (!pools[pk]) {
        pools[pk] = { key: pk, isReal: q.isRealExam, year: q.year || 0, total: 0, done: 0 };
      }
      pools[pk].total += 1;
      if (store.practiced[q.id]) pools[pk].done += 1;
    }

    const sortedPools = Object.values(pools).sort((a, b) => {
      if (a.isReal !== b.isReal) return a.isReal ? -1 : 1;
      if (b.year !== a.year) return b.year - a.year;
      return b.total - a.total;
    });

    return `
      <div class="card">
        <h3 class="card-title">🛡️ 真题防剧透分池台账</h3>
        <p class="card-sub">
          解决“先刷单模块、后面做整套真题会记住答案”的痛点：把你打算留到冲刺期整套模考的年份/省份点「封存」，日常自由组卷会自动绕开它们！
        </p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-subtle btn-sm" data-action="quick-lock-recent">🔒 一键封存 2024-2025 国考</button>
          <button class="btn btn-outline btn-sm" data-action="unlock-all-pools">全部解除封存</button>
        </div>
      </div>

      ${sortedPools
        .map((p) => {
          const isLocked = !!store.lockedPools[p.key];
          return `
          <div class="pool-item ${isLocked ? "locked" : ""}">
            <div>
              <div style="font-weight:700;font-size:14.5px;">
                ${isLocked ? "🔒 " : ""}${escapeHtml(p.key)}
              </div>
              <div class="muted-note" style="font-size:12px;">
                已刷 <b>${p.done}</b> / 共 ${p.total} 题 ${isLocked ? "· 已封存保护（自由组卷自动跳过）" : ""}
              </div>
            </div>
            <button class="btn ${isLocked ? "btn-accent" : "btn-outline"} btn-sm" data-action="toggle-pool-lock" data-pool="${escapeHtml(p.key)}">
              ${isLocked ? "已封存" : "封存保护"}
            </button>
          </div>`;
        })
        .join("")}
    `;
  }

  function renderSettingsTab() {
    return `
      <div class="card">
        <h3 class="card-title">📲 添加到手机桌面（像原生 App 一样离线用）</h3>
        <div class="muted-note" style="line-height:1.7;">
          • <b>iPhone (Safari)</b>：点底部中间「分享」图标 → 下滑选择「添加到主屏幕」。<br/>
          • <b>安卓 (Chrome / Edge / 系统浏览器)</b>：点右上角菜单 →「添加到主屏幕 / 安装应用」。<br/>
          • 安装后支持全屏沉浸刷题，坐地铁没信号也能离线打开。
        </div>
      </div>

      <div class="card">
        <h3 class="card-title">💾 学习进度备份与新试卷导入</h3>
        <p class="card-sub">刷题记录与错题本保存在手机本地，定期导出备份不怕清理浏览器缓存</p>
        <div style="display:flex;gap:8px;margin-bottom:10px;">
          <button class="btn btn-primary" style="flex:1;" data-action="export-backup">导出进度备份</button>
          <label class="btn btn-outline" style="flex:1;cursor:pointer;">
            导入恢复进度
            <input type="file" id="import-backup-file" accept=".json" style="display:none;" />
          </label>
        </div>
        <label class="btn btn-subtle btn-block" style="cursor:pointer;color:var(--primary);">
          📥 导入新模块 / 整套真题题包 (.json)
          <input type="file" id="import-pack-file" accept=".json" style="display:none;" />
        </label>
      </div>

      <div class="card">
        <h3 class="card-title">⚖️ 整套真题估分权重配置（每题分值）</h3>
        <p class="card-sub">以后导入整套五模块真题卷时，将按以下分值估算行测总分</p>
        ${Object.keys(DEFAULT_WEIGHTS)
          .map(
            (mod) => `
          <div style="display:flex;align-items:center;justify-content:space-between;padding:6px 0;">
            <span style="font-size:14px;">${mod}</span>
            <input type="number" step="0.1" min="0.1" max="3" value="${store.prefs.weights[mod]}" data-weight-mod="${mod}" class="input-field" style="width:90px;margin:0;text-align:center;" />
          </div>`
          )
          .join("")}
        <button class="btn btn-subtle btn-sm" style="margin-top:8px;" data-action="save-weights">保存分值权重</button>
      </div>

      <div class="card">
        <h3 class="card-title">💬 可选：手机端实时追问 API（不填也完全可用）</h3>
        <p class="card-sub">默认使用我预先生成的盲做答案与解析（0 Token 离线可看）。若想在手机上针对某道题继续打字追问，可填兼容 OpenAI 格式的接口（如免费 Gemini API Key）：</p>
        <div class="muted-note">接口地址 (Base URL)：</div>
        <input id="cfg-api-base" class="input-field" value="${escapeHtml(store.prefs.apiBaseUrl)}" placeholder="https://generativelanguage.googleapis.com/v1beta/openai" />
        <div class="muted-note" style="margin-top:8px;">模型名称：</div>
        <input id="cfg-api-model" class="input-field" value="${escapeHtml(store.prefs.apiModel)}" placeholder="gemini-2.5-flash" />
        <div class="muted-note" style="margin-top:8px;">API Key（仅存你手机本地）：</div>
        <input id="cfg-api-key" type="password" class="input-field" value="${escapeHtml(store.prefs.apiKey)}" placeholder="选填，留空则纯离线模式" />
        <button class="btn btn-subtle btn-sm" style="margin-top:10px;" data-action="save-api-cfg">保存接口配置</button>
      </div>

      <div class="card">
        <button class="btn btn-outline btn-block" data-action="relock-app">🔒 重新锁定访问口令</button>
      </div>
    `;
  }

  function renderAskAiSheet() {
    const qid = ui.askAiQid;
    const q = qMap.get(qid);
    const chats = store.aiChats[qid] || [];
    const hasKey = !!(store.prefs.apiKey && store.prefs.apiKey.trim());

    return `
      <div class="sheet-backdrop" data-action="close-sheet-backdrop">
        <div class="sheet-panel">
          <div class="sheet-header">
            <strong style="font-size:16px;">💬 针对本题深度追问</strong>
            <button class="btn btn-subtle btn-sm" data-action="close-sheet">关闭</button>
          </div>
          ${
            !hasKey
              ? `<div class="callout callout-warn" style="margin-top:0;">
                  当前为<b>零 API 费纯离线模式</b>。如果你在手机上对这道题（${escapeHtml(q ? q.id : "")}）还有疑惑，可以记下题号发回电脑端问我，或者在「设置」里填入免费 Gemini API Key 开启手机实时追问。
                </div>`
              : `
                <div style="max-height:42dvh;overflow-y:auto;margin-bottom:10px;">
                  ${
                    chats.length === 0
                      ? `<div class="muted-note">直接输入你的困惑，例如：“为什么 B 项不能作为对策优选？”</div>`
                      : chats
                          .map(
                            (m) => `
                        <div class="callout ${m.role === "user" ? "callout-ref" : "callout-ai"}" style="margin-top:8px;">
                          <b>${m.role === "user" ? "你" : "🤖 AI"}：</b>${escapeHtml(m.content)}
                        </div>`
                          )
                          .join("")
                  }
                </div>
                <form id="ask-ai-form" style="display:flex;gap:8px;">
                  <input id="ask-ai-input" class="input-field" style="margin:0;flex:1;" placeholder="输入你不理解的选项或纠结点..." ${ui.askAiLoading ? "disabled" : ""} />
                  <button type="submit" class="btn btn-primary" ${ui.askAiLoading ? "disabled" : ""}>${ui.askAiLoading ? "思考中" : "发送"}</button>
                </form>
              `
          }
        </div>
      </div>
    `;
  }

  async function handleAskAiSubmit(questionText) {
    const qid = ui.askAiQid;
    const q = qMap.get(qid);
    const rev = getReviewVault()[qid];
    if (!q || !rev || !questionText.trim()) return;

    if (!store.aiChats[qid]) store.aiChats[qid] = [];
    store.aiChats[qid].push({ role: "user", content: questionText.trim() });
    ui.askAiLoading = true;
    render();

    try {
      const base = store.prefs.apiBaseUrl.replace(/\/+$/, "");
      const sysPrompt =
        "你是公考行测言语理解资深辅导老师。请针对考生的追问，结合题干、选项与参考答案，用简明、直击命题陷阱的考场视角解答（控制在200字以内）。";
      const contextMsg = `【题型】${q.subType}\n【题干】${q.stem}\n${q.prompt}\n【选项】A.${q.options.A} B.${q.options.B} C.${q.options.C} D.${q.options.D}\n【参考答案】${rev.answer}\n【原解析】${rev.explanation}`;

      const messages = [
        { role: "system", content: sysPrompt },
        { role: "user", content: contextMsg },
        { role: "assistant", content: "好的，我已了解题目和解析，请说出你的疑问。" },
        ...store.aiChats[qid]
      ];

      const resp = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${store.prefs.apiKey.trim()}`
        },
        body: JSON.stringify({
          model: store.prefs.apiModel.trim() || "gemini-2.5-flash",
          messages
        })
      });
      const data = await resp.json();
      const reply =
        (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) ||
        (data.error && data.error.message) ||
        "未获取到回复，请检查 API 配置。";
      store.aiChats[qid].push({ role: "assistant", content: reply });
      saveStore();
    } catch (err) {
      store.aiChats[qid].push({ role: "assistant", content: "请求失败：" + err.message });
    } finally {
      ui.askAiLoading = false;
      render();
    }
  }

  // Event Delegation & Handlers
  function bindEvents() {
    const unlockForm = document.getElementById("unlock-form");
    if (unlockForm) {
      unlockForm.onsubmit = (e) => {
        e.preventDefault();
        const val = document.getElementById("unlock-input").value;
        if (tryUnlockWithCode(val)) {
          ui.lockError = "";
          ui.view = "tab";
          render();
        } else {
          ui.lockError = "口令不正确，请重试";
          render();
        }
      };
    }

    const askForm = document.getElementById("ask-ai-form");
    if (askForm) {
      askForm.onsubmit = (e) => {
        e.preventDefault();
        const inp = document.getElementById("ask-ai-input");
        if (inp && inp.value.trim()) handleAskAiSubmit(inp.value);
      };
    }

    const backupInput = document.getElementById("import-backup-file");
    if (backupInput) {
      backupInput.onchange = (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          try {
            const imported = JSON.parse(reader.result);
            if (imported && imported.practiced && imported.sessions) {
              store = { ...store, ...imported };
              saveStore();
              alert("学习进度与错题本恢复成功！");
              render();
            } else {
              alert("备份文件格式不正确");
            }
          } catch {
            alert("解析备份 JSON 失败");
          }
        };
        reader.readAsText(file);
      };
    }

    const packInput = document.getElementById("import-pack-file");
    if (packInput) {
      packInput.onchange = (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          try {
            const pack = JSON.parse(reader.result);
            if (!Array.isArray(pack.questions)) {
              alert("题包格式无效：缺少 questions 数组");
              return;
            }
            const publicQs = [];
            const revs = {};
            for (const q of pack.questions) {
              const { answer, explanation, optionNotes, articleOrigin, aiAnswer, aiConfidence, aiQuickTip, aiTrapNote, ...pub } = q;
              publicQs.push(pub);
              if (answer) {
                revs[q.id] = {
                  answer,
                  explanation: explanation || "",
                  optionNotes: optionNotes || {},
                  articleOrigin: articleOrigin || "",
                  hasAiSolve: !!aiAnswer,
                  aiAnswer: aiAnswer || null,
                  aiConfidence: aiConfidence || null,
                  aiQuickTip: aiQuickTip || "",
                  aiTrapNote: aiTrapNote || ""
                };
              }
            }
            const existingRaw = localStorage.getItem(CUSTOM_PACKS_KEY);
            const list = existingRaw ? JSON.parse(existingRaw) : [];
            list.push({ papers: pack.papers || [], questions: publicQs, reviews: revs });
            localStorage.setItem(CUSTOM_PACKS_KEY, JSON.stringify(list));
            reviewVault = null;
            mergeCustomPacks();
            rebuildQuestionMap();
            alert(`成功导入 ${publicQs.length} 道题目！`);
            render();
          } catch (err) {
            alert("导入题包失败：" + err.message);
          }
        };
        reader.readAsText(file);
      };
    }
  }

  document.addEventListener("click", (e) => {
    const zoomImg = e.target.closest("[data-zoom]");
    if (zoomImg) {
      const lb = document.getElementById("lightbox");
      const lbImg = document.getElementById("lightbox-img");
      lbImg.src = zoomImg.getAttribute("data-zoom");
      lb.classList.remove("hidden");
      return;
    }

    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const act = btn.getAttribute("data-action");

    if (act === "close-sheet-backdrop" && e.target !== btn) return;

    switch (act) {
      case "switch-tab":
        ui.tab = btn.getAttribute("data-tab");
        ui.view = "tab";
        render();
        window.scrollTo(0, 0);
        break;

      case "open-sheet":
        ui.sheet = btn.getAttribute("data-sheet");
        render();
        break;

      case "toggle-fullscreen":
        toggleFullscreen();
        break;

      case "close-sheet":
      case "close-sheet-backdrop":
        ui.sheet = null;
        render();
        break;

      case "set-theme":
        store.prefs.theme = btn.getAttribute("data-val");
        saveStore();
        render();
        break;

      case "set-fontsize":
        store.prefs.fontSize = btn.getAttribute("data-val");
        saveStore();
        render();
        break;

      case "toggle-autonext":
        store.prefs.autoNext = btn.checked;
        saveStore();
        break;

      case "toggle-hidesource":
        store.prefs.hideSourceInQuiz = btn.checked;
        saveStore();
        render();
        break;

      case "start-paper": {
        const pid = btn.getAttribute("data-paper");
        const paper = quizBank.papers.find((p) => p.id === pid);
        if (!paper) return;
        startQuizSession({
          title: paper.title,
          paperId: paper.id,
          mode: paper.mode || "module",
          targetSec: paper.targetSecPerQuestion || 50,
          questionIds: [...paper.questionIds]
        });
        break;
      }

      case "resume-quiz":
        if (store.activeQuiz) {
          store.activeQuiz.paused = false;
          ui.view = "quiz";
          ensureTimer();
          render();
        }
        break;

      case "discard-quiz":
        if (confirm("确定放弃当前未完成的作答进度吗？")) {
          store.activeQuiz = null;
          saveStore();
          render();
        }
        break;

      case "set-builder-subtype":
        ui.builder.subType = btn.getAttribute("data-val");
        render();
        break;

      case "set-builder-count":
        ui.builder.count = Number(btn.getAttribute("data-val"));
        render();
        break;

      case "toggle-builder-unseen":
        ui.builder.onlyUnseen = btn.checked;
        break;

      case "toggle-builder-pool":
        ui.builder.respectPoolLock = btn.checked;
        break;

      case "set-paper-cat":
        ui.paperCategory = btn.getAttribute("data-val");
        render();
        break;

      case "start-custom": {
        const exprSet = new Set(["语句排序题", "语句填空题", "接语选择题"]);
        const detailSet = new Set(["细节判断题", "标题填入题", "词句理解题"]);
        let pool = quizBank.questions.filter((q) => {
          if (ui.builder.respectPoolLock && store.lockedPools[poolKeyOf(q)]) return false;
          if (ui.builder.subType === "ALL") return true;
          if (ui.builder.subType === "EXPR") return exprSet.has(q.subType);
          if (ui.builder.subType === "DETAIL") return detailSet.has(q.subType);
          return q.subType === ui.builder.subType;
        });

        if (ui.builder.onlyUnseen) {
          const unseen = pool.filter((q) => !store.practiced[q.id]);
          if (unseen.length >= Math.min(5, ui.builder.count)) {
            pool = unseen;
          }
        }
        // Shuffle
        const shuffled = [...pool].sort(() => Math.random() - 0.5).slice(0, ui.builder.count);
        const labelMap = {
          ALL: "言语混合快刷",
          中心理解题: "中心理解专项",
          逻辑填空题: "逻辑填空专项",
          EXPR: "语句表达专项",
          DETAIL: "细节标题词句专项"
        };
        startQuizSession({
          title: `${labelMap[ui.builder.subType] || "自由组卷"}（${shuffled.length}题）`,
          mode: "module",
          targetSec: 50,
          questionIds: shuffled.map((q) => q.id)
        });
        break;
      }

      case "exit-quiz":
        saveStore();
        ui.view = "tab";
        ui.sheet = null;
        render();
        break;

      case "toggle-pause":
        if (store.activeQuiz) {
          store.activeQuiz.paused = !store.activeQuiz.paused;
          saveStore();
          render();
        }
        break;

      case "pick-option": {
        const aq = store.activeQuiz;
        if (!aq) return;
        const opt = btn.getAttribute("data-opt");
        const qid = aq.questionIds[aq.currentIndex];
        const rec = aq.perQ[qid];
        rec.pick = opt;
        rec.eliminated = rec.eliminated.filter((x) => x !== opt);
        saveStore();
        if (store.prefs.autoNext && aq.currentIndex < aq.questionIds.length - 1) {
          aq.currentIndex += 1;
          render();
          window.scrollTo(0, 0);
        } else {
          render();
        }
        break;
      }

      case "elim-option": {
        const aq = store.activeQuiz;
        if (!aq) return;
        const opt = btn.getAttribute("data-opt");
        const qid = aq.questionIds[aq.currentIndex];
        const rec = aq.perQ[qid];
        if (rec.eliminated.includes(opt)) {
          rec.eliminated = rec.eliminated.filter((x) => x !== opt);
        } else {
          rec.eliminated.push(opt);
          if (rec.pick === opt) rec.pick = "";
        }
        saveStore();
        render();
        break;
      }

      case "toggle-uncertain": {
        const aq = store.activeQuiz;
        if (!aq) return;
        const qid = aq.questionIds[aq.currentIndex];
        aq.perQ[qid].uncertain = !aq.perQ[qid].uncertain;
        saveStore();
        render();
        break;
      }

      case "prev-q":
        if (store.activeQuiz && store.activeQuiz.currentIndex > 0) {
          store.activeQuiz.currentIndex -= 1;
          render();
          window.scrollTo(0, 0);
        }
        break;

      case "next-q":
        if (store.activeQuiz && store.activeQuiz.currentIndex < store.activeQuiz.questionIds.length - 1) {
          store.activeQuiz.currentIndex += 1;
          render();
          window.scrollTo(0, 0);
        }
        break;

      case "jump-q":
        if (store.activeQuiz) {
          store.activeQuiz.currentIndex = Number(btn.getAttribute("data-idx"));
          ui.sheet = null;
          render();
          window.scrollTo(0, 0);
        }
        break;

      case "submit-quiz":
        submitActiveQuiz();
        break;

      case "open-report":
        ui.reportSessionId = btn.getAttribute("data-session");
        ui.reportFilter = "all";
        ui.view = "report";
        render();
        window.scrollTo(0, 0);
        break;

      case "back-home":
        ui.view = "tab";
        render();
        window.scrollTo(0, 0);
        break;

      case "set-report-filter":
        ui.reportFilter = btn.getAttribute("data-val");
        render();
        break;

      case "toggle-err-tag": {
        const qid = btn.getAttribute("data-qid");
        const tag = btn.getAttribute("data-tag");
        if (!store.mistakes[qid]) {
          store.mistakes[qid] = {
            addedAt: new Date().toISOString(),
            kind: "wrong",
            tags: [tag],
            mastered: false,
            lastPick: ""
          };
        } else {
          const tags = store.mistakes[qid].tags || [];
          store.mistakes[qid].tags = tags.includes(tag) ? tags.filter((t) => t !== tag) : [...tags, tag];
        }
        saveStore();
        render();
        break;
      }

      case "open-ask-ai":
        ui.askAiQid = btn.getAttribute("data-qid");
        ui.sheet = "askai";
        render();
        break;

      case "set-mistake-kind":
        ui.mistakeFilter.kind = btn.getAttribute("data-val");
        render();
        break;

      case "set-mistake-tag":
        ui.mistakeFilter.tag = btn.getAttribute("data-val");
        render();
        break;

      case "toggle-mastered": {
        const qid = btn.getAttribute("data-qid");
        if (store.mistakes[qid]) {
          store.mistakes[qid].mastered = !store.mistakes[qid].mastered;
          saveStore();
          render();
        }
        break;
      }

      case "redo-mistakes": {
        const allIds = Object.keys(store.mistakes).filter((id) => qMap.has(id));
        const filtered = allIds.filter((id) => {
          const m = store.mistakes[id];
          if (ui.mistakeFilter.kind === "active" && m.mastered) return false;
          if (ui.mistakeFilter.kind === "wrong" && (m.mastered || m.kind !== "wrong")) return false;
          if (ui.mistakeFilter.kind === "uncertain" && (m.mastered || m.kind !== "uncertain")) return false;
          if (ui.mistakeFilter.kind === "mastered" && !m.mastered) return false;
          if (ui.mistakeFilter.tag !== "ALL" && !(m.tags || []).includes(ui.mistakeFilter.tag)) return false;
          return true;
        });
        const picked = filtered.sort(() => Math.random() - 0.5).slice(0, 20);
        startQuizSession({
          title: `错题本无痕二刷（${picked.length}题）`,
          mode: "module",
          targetSec: 50,
          questionIds: picked
        });
        break;
      }

      case "toggle-pool-lock": {
        const pk = btn.getAttribute("data-pool");
        store.lockedPools[pk] = !store.lockedPools[pk];
        saveStore();
        render();
        break;
      }

      case "quick-lock-recent":
        for (const q of quizBank.questions) {
          const pk = poolKeyOf(q);
          if (q.isRealExam && q.region === "国考" && q.year >= 2024) {
            store.lockedPools[pk] = true;
          }
        }
        saveStore();
        render();
        break;

      case "unlock-all-pools":
        store.lockedPools = {};
        saveStore();
        render();
        break;

      case "export-backup": {
        const blob = new Blob([JSON.stringify(store, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `xingce-study-backup-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
        break;
      }

      case "save-weights": {
        document.querySelectorAll("[data-weight-mod]").forEach((inp) => {
          const mod = inp.getAttribute("data-weight-mod");
          const val = parseFloat(inp.value);
          if (!isNaN(val) && val > 0) store.prefs.weights[mod] = val;
        });
        saveStore();
        alert("估分权重已保存！");
        break;
      }

      case "save-api-cfg": {
        store.prefs.apiBaseUrl = document.getElementById("cfg-api-base").value.trim();
        store.prefs.apiModel = document.getElementById("cfg-api-model").value.trim();
        store.prefs.apiKey = document.getElementById("cfg-api-key").value.trim();
        saveStore();
        alert("接口配置已保存到本机！");
        break;
      }

      case "relock-app":
        localStorage.removeItem(UNLOCK_KEY);
        quizBank = null;
        render();
        break;
    }
  });

  document.getElementById("lightbox-close").addEventListener("click", () => {
    document.getElementById("lightbox").classList.add("hidden");
  });

  document.addEventListener("fullscreenchange", () => render());
  document.addEventListener("webkitfullscreenchange", () => render());

  // Boot
  const savedCode = localStorage.getItem(UNLOCK_KEY);
  if (savedCode) {
    tryUnlockWithCode(savedCode);
  }
  render();

  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }
})();
