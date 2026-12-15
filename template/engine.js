"use strict";
// フィードバック受け口API（問題配信APIとは別の Worker。投票・修正依頼・PV の書き込みはここだけ）。
const FEEDBACK_API = "https://sq-feedback-api.sola-labo.workers.dev";
// 修正依頼フォームの Turnstile サイトキー。空の間はフォームに「現在、受付を準備中です」と表示し、送信できない。
const TURNSTILE_SITE_KEY = "0x4AAAAAAGBlMJsZ80NAuYbZ";
document.addEventListener("DOMContentLoaded", async () => {
  const fallbackConfig = /* TITLE_CONFIG */ null;
  const data = await loadData();
  const book = isObject(data?.config) ? data.config : {};
  // data.js が差し替えられても、試験情報・公式リンク・記録の保存先は生成時の設定を使う。
  // 書名と状態文言は、サイト設定で明示したとき（bookNamePinned / bookStatusPinned）はそちらを優先する。
  // data.js の config は API 再生成で古い定型文のまま残ることがある。
  const siteStatus = text(fallbackConfig.bookStatus).trim();
  const dataStatus = text(book.bookStatus).trim();
  const siteName = text(fallbackConfig.bookName).trim();
  const dataName = text(book.bookName).trim();
  const CONFIG = {
    ...fallbackConfig,
    bookName: fallbackConfig.bookNamePinned === true && siteName ? siteName : (dataName || siteName),
    bookStatus: fallbackConfig.bookStatusPinned === true && siteStatus ? siteStatus : (dataStatus || siteStatus)
  };
  const $ = (id) => document.getElementById(id);
  const emptyMessage = data ? "問題は順次追加中です" : "問題データを読み込めませんでした。ページを再読み込みしてください。";
  const sessionVersion = 1;
  const storagePrefix = CONFIG.storagePrefix + "v1:";
  const modes = new Map([
    ["random-choice", { title: "ランダム・択一", description: "全分野から、選択肢を選んで解く。" }],
    ["random-ichi", { title: "ランダム・一問一答", description: "全分野から、記述の正誤を答える。", ichi: true }],
    ["field-choice", { title: "分野別・択一", description: "選んだ分野を、択一で練習する。", field: true }],
    ["field-ichi", { title: "分野別・一問一答", description: "選んだ分野を、○×で練習する。", field: true, ichi: true }]
  ]);
  const fields = new Map(CONFIG.fields.map((field) => [String(field.id), field]));
  const rounds = new Map();
  const questions = new Map();
  const memory = new Map();
  const storage = {
    read(key) {
      if (memory.has(key)) return memory.get(key);
      try {
        const raw = localStorage.getItem(storagePrefix + key);
        if (raw === null) return null;
        const parsed = JSON.parse(raw);
        if (parsed === null) this.remove(key);
        return parsed;
      } catch {
        this.remove(key);
        return null;
      }
    },
    write(key, value) {
      try {
        localStorage.setItem(storagePrefix + key, JSON.stringify(value));
        memory.delete(key);
      } catch {
        memory.set(key, structuredClone(value));
        $("storage-status").textContent = "このブラウザーでは学習記録を保存できません。";
      }
    },
    remove(key) {
      memory.delete(key);
      try {
        localStorage.removeItem(storagePrefix + key);
      } catch {
        // 保存領域にアクセスできなくても練習を続けられる。
      }
    }
  };
  let selectedMode = null;
  let active = null;

  function node(tag, value = "", className = "") {
    const element = document.createElement(tag);
    element.textContent = value;
    if (className) element.className = className;
    return element;
  }

  function button(label, action, className = "btn") {
    const element = node("button", label, className);
    element.type = "button";
    element.addEventListener("click", action);
    return element;
  }

  function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function text(value) {
    return typeof value === "string" ? value : "";
  }

  // 問題文・解説は Markdown を正本にしたプレーンテキスト。表の行だけを表にし、他はそのまま出す。
  // 中身は textContent だけで入れる（HTML として解釈しない）。
  function tableCells(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|") || trimmed.length < 2) return null;
    const cells = [];
    let current = "";
    const inner = trimmed.slice(1, -1);
    for (let i = 0; i < inner.length; i++) {
      const char = inner[i];
      if (char === "\\" && inner[i + 1] === "|") {
        current += "|";
        i++;
        continue;
      }
      if (char === "|") {
        cells.push(current.trim());
        current = "";
        continue;
      }
      current += char;
    }
    cells.push(current.trim());
    return cells.length >= 2 ? cells : null;
  }

  function columnAlign(cells) {
    if (!cells) return null;
    const align = [];
    for (const cell of cells) {
      if (!/^:?-{3,}:?$/.test(cell)) return null;
      if (cell.startsWith(":") && cell.endsWith(":")) align.push("center");
      else if (cell.endsWith(":")) align.push("right");
      else align.push("left");
    }
    return align;
  }

  function markdownParts(value) {
    const lines = String(value).replace(/\r\n/g, "\n").split("\n");
    const parts = [];
    let buffer = [];
    const flush = () => {
      if (!buffer.length) return;
      parts.push({ type: "text", value: buffer.join("\n") });
      buffer = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const header = tableCells(lines[i]);
      const align = columnAlign(tableCells(lines[i + 1] ?? ""));
      if (!header || !align || align.length !== header.length) {
        buffer.push(lines[i]);
        continue;
      }
      flush();
      const rows = [];
      i += 2;
      while (i < lines.length) {
        const row = tableCells(lines[i]);
        if (!row) break;
        rows.push(row);
        i++;
      }
      i--;
      parts.push({ type: "table", header, align, rows });
    }
    flush();
    return parts;
  }

  function markdownTable(part) {
    const wrap = node("div", "", "md-table-wrap");
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", "表。横に長いときはスクロールできます");
    const table = document.createElement("table");
    table.className = "md-table";
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    part.header.forEach((cell, index) => {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = cell;
      const align = part.align[index];
      if (align === "right" || align === "center") th.classList.add("align-" + align);
      headRow.append(th);
    });
    head.append(headRow);
    const body = document.createElement("tbody");
    for (const row of part.rows) {
      const tr = document.createElement("tr");
      part.header.forEach((_, index) => {
        const td = document.createElement("td");
        td.textContent = row[index] ?? "";
        const align = part.align[index];
        if (align === "right" || align === "center") td.classList.add("align-" + align);
        tr.append(td);
      });
      body.append(tr);
    }
    table.append(head, body);
    wrap.append(table);
    return wrap;
  }

  function richText(value, className) {
    const parts = markdownParts(value);
    if (!parts.some((part) => part.type === "table")) return node("p", value, className);
    const box = node("div", "", className + " md-rich");
    for (const part of parts) {
      if (part.type === "text") {
        if (!part.value) continue;
        box.append(node("p", part.value, "md-text"));
      } else box.append(markdownTable(part));
    }
    return box;
  }

  function coverAddress(value) {
    const raw = text(value).trim();
    if (!raw) return "";
    if (raw.startsWith("https://")) {
      try {
        const url = new URL(raw);
        if (url.username || url.password) return "";
        return url.href;
      } catch {
        return "";
      }
    }
    if (!/^(?:[\w.-]+\/)*[\w.-]+$/.test(raw)) return "";
    return raw;
  }

  function numberOrText(value) {
    return Number.isFinite(value) ? value : text(value) || undefined;
  }

  function decimalInteger(value) {
    if (typeof value === "number") return value;
    return typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  }

  function isDescriptive(question) {
    return question?.type === "descriptive";
  }

  // 公開サイトは認証コードを読まず、送らず、401 でも入力画面を出さない。
  async function loadPublishedQuestions(parsed) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    try {
      const apiResponse = await fetch(
        "https://sq-questions-api.sola-labo.workers.dev/v1/tools/" + encodeURIComponent(fallbackConfig.tool) + "/questions",
        { credentials: "omit", redirect: "error", signal: controller.signal }
      );
      if (apiResponse.ok) {
        const apiData = await apiResponse.json();
        if (Array.isArray(apiData?.questions) && apiData.questions.length > 0) {
          return { ...parsed, questions: apiData.questions };
        }
      }
    } catch {
      // API の失敗・タイムアウト時は data.js の問題を使う。
    } finally {
      clearTimeout(timeout);
    }
    return parsed;
  }

  async function loadData() {
    try {
      const response = await fetch("./data.js", {
        mode: "same-origin", credentials: "omit", redirect: "error"
      });
      if (!response.ok) return null;
      let source = (await response.text()).trim();
      const marker = "// Generated empty data by node template/build.mjs";
      if (source.startsWith(marker + "\n") || source.startsWith(marker + "\r\n")) {
        source = source.slice(marker.length).trimStart();
      }
      // 従来の window.EXAM_DATA 形式は外枠だけ除き、中身は厳密に JSON として読む。
      const legacy = /^window\.EXAM_DATA\s*=\s*/.exec(source);
      if (legacy) source = source.slice(legacy[0].length).replace(/;\s*$/, "");
      const parsed = JSON.parse(source);
      if (!isObject(parsed)) return null;
      if (fallbackConfig.public === true) return await loadPublishedQuestions(parsed);
      const accessKey = fallbackConfig.storagePrefix + "v1:accessCode";
      let code = "";
      try { code = text(localStorage.getItem(accessKey)); } catch { /* 保存不可でも入力できる。 */ }
      let rejected = false;
      while (true) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3000);
        let locked = false;
        let questionCount = 0;
        try {
          const apiResponse = await fetch(
            "https://sq-questions-api.sola-labo.workers.dev/v1/tools/" + encodeURIComponent(fallbackConfig.tool) + "/questions",
            { credentials: "omit", redirect: "error", signal: controller.signal,
              headers: code ? { "X-Access-Code": code } : {} }
          );
          if (apiResponse.status === 401) {
            locked = true;
            try { localStorage.removeItem(accessKey); } catch { /* 保存不可でも再入力できる。 */ }
            const body = await apiResponse.json();
            if (Number.isSafeInteger(body?.questionCount) && body.questionCount >= 0) {
              questionCount = body.questionCount;
            }
          } else if (apiResponse.ok) {
            const apiData = await apiResponse.json();
            if (code) {
              try { localStorage.setItem(accessKey, code); } catch { /* 今回の練習は継続する。 */ }
            }
            if (Array.isArray(apiData?.questions) && apiData.questions.length > 0) {
              return { ...parsed, questions: apiData.questions };
            }
          }
        } catch {
          // API の失敗・タイムアウト時は data.js の問題を使う。
        } finally {
          clearTimeout(timeout);
        }
        if (!locked) break;
        code = await requestAccessCode(questionCount, rejected || Boolean(code));
        rejected = true;
      }
      return parsed;
    } catch {
      return null;
    } finally {
      document.getElementById("access-gate")?.remove();
      document.getElementById("modes").hidden = false;
    }
  }

  function requestAccessCode(questionCount, rejected) {
    document.getElementById("modes").hidden = true;
    document.getElementById("practice-notice").hidden = true;
    document.getElementById("access-gate")?.remove();
    const form = node("form", "", "card gate");
    form.id = "access-gate";
    const label = node("label", "認証コード");
    label.htmlFor = "access-code";
    const input = node("input");
    input.id = "access-code";
    input.type = "password";
    input.autocomplete = "off";
    input.required = true;
    const submit = node("button", "表示する", "btn primary");
    submit.type = "submit";
    const message = node("p", rejected ? "コードが違います" : "");
    message.setAttribute("role", "status");
    form.append(node("p", "このサイトには " + questionCount + "問 の問題があります。書籍に記載の認証コードを入力してください"),
      label, input, submit, message);
    document.getElementById("practice").append(form);
    input.focus();
    return new Promise((resolve) => {
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (submit.disabled || !input.value.trim()) return;
        submit.disabled = true;
        input.disabled = true;
        resolve(input.value.trim());
      });
    });
  }

  function list(value) {
    return Array.isArray(value) ? value : [];
  }

  function normalizeDigits(value) {
    return value.replace(/[０-９]/g, (ch) => String("０１２３４５６７８９".indexOf(ch)));
  }

  // 実施回は source の「第N回」を優先する。source に無い問題は、出典として書かれた legal_basis から読む。
  function examRoundFromText(value) {
    if (typeof value !== "string") return null;
    const match = value.match(/第\s*([0-9０-９]+)\s*回/);
    if (!match) return null;
    const round = Number(normalizeDigits(match[1]));
    if (!Number.isSafeInteger(round) || round < 1 || round > 999) return null;
    const yearMatch = value.match(/[（(]\s*((?:令和|平成|昭和)\s*(?:[0-9０-９]+|元)\s*年度)\s*[）)]/);
    const year = yearMatch ? normalizeDigits(yearMatch[1]).replace(/\s+/g, "") : "";
    return { id: String(round), year };
  }

  function isExamCitation(value) {
    const trimmed = value.trim();
    return trimmed.startsWith("出典：") || trimmed.startsWith("出典:");
  }

  function examRoundOfRaw(raw) {
    const fromSource = examRoundFromText(raw?.source);
    if (fromSource) return fromSource;
    for (const entry of list(raw?.explanation?.legal_basis)) {
      if (typeof entry !== "string" || !isExamCitation(entry)) continue;
      const parsed = examRoundFromText(entry);
      if (parsed) return parsed;
    }
    return null;
  }

  function roundFields(raw) {
    const round = examRoundOfRaw(raw);
    return { examRound: round?.id ?? "", examYear: round?.year ?? "" };
  }

  // answer は従来どおり必須。answers / accepted_answers は追加で認める肢（1始まり）。
  function acceptedChoiceNumbers(raw, optionCount, answer) {
    const accepted = new Set([answer]);
    for (const entries of [raw?.answers, raw?.accepted_answers]) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const no = decimalInteger(entry);
        if (Number.isSafeInteger(no) && no >= 1 && no <= optionCount) accepted.add(no);
      }
    }
    return [...accepted].sort((a, b) => a - b);
  }

  function roundShortLabel(round) {
    return "第" + round.id + "回" + (round.year ? "（" + round.year + "）" : "");
  }

  function selectorMatches(question, mode, selector) {
    const info = modes.get(mode);
    if (info?.round) return selector !== "" && question.examRound === selector;
    if (info?.field) return !selector || question.field === selector;
    return true;
  }

  function choiceAnswerText(question, order) {
    const positions = [];
    order.forEach((no, index) => {
      if (question.acceptedAnswers.includes(no)) positions.push(index + 1);
    });
    if (positions.length <= 1) {
      const position = positions[0] || order.indexOf(question.answer) + 1;
      return { heading: "正解は選択肢 " + position, note: "" };
    }
    const joined = positions.length === 2 ? positions[0] + " と " + positions[1] : positions.join("・");
    const phrase = positions.length === 2 ? "どちらも正解" : "いずれも正解";
    return {
      heading: "正解は選択肢 " + joined + "（" + phrase + "）",
      note: "この問題は、選択肢 " + joined + " の" + phrase + "です。"
    };
  }

  function shuffle(values) {
    const result = values.slice();
    for (let i = result.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  }

  function localDay(now = new Date()) {
    const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    return jst.toISOString().slice(0, 10);
  }

  function examSchedule() {
    const today = localDay();
    const dates = CONFIG.exams;
    const next = dates.find((entry) => (entry.end || entry.date) >= today);
    const formatDate = (date) => date.replaceAll("-", "/");
    if (!next) {
      const previous = dates.at(-1);
      $("exam-status").textContent = CONFIG.scheduleNote
        ? (CONFIG.scheduleTitle ?? "受験地・種類別の日程")
        : "次回の試験日程は未確認";
      $("exam-date").textContent = CONFIG.scheduleNote ||
        (previous ? "直近の公式日程 " + formatDate(previous.end || previous.date) : "");
      return;
    }
    const days = (Date.parse(next.date) - Date.parse(today)) / 86400000;
    const range = next.end ? "〜" + formatDate(next.end) : "";
    $("exam-status").textContent = days > 0
      ? (next.end ? "試験期間開始まで " : "試験まで ") + days + "日"
      : (next.end ? "試験期間中" : "本日が試験日です");
    $("exam-date").textContent = [next.label, formatDate(next.date) + range].filter(Boolean).join("　");
  }

  function loadQuestions() {
    function add(raw, setTitle) {
      const id = raw?.id;
      if ((typeof id !== "string" && !Number.isSafeInteger(id)) || id === "") return;
      if (questions.has(String(id)) || typeof raw.question !== "string") return;
      if (raw.type === "descriptive") {
        questions.set(String(id), {
          id: String(id), type: "descriptive",
          field: String(numberOrText(raw.field) ?? ""), fieldName: text(raw.field_name),
          stem: raw.question, modelAnswer: text(raw.model_answer),
          acceptableRange: text(raw.acceptable_range), scoring: text(raw.scoring),
          explanation: {
            summary: text(raw.explanation?.summary),
            legal_basis: list(raw.explanation?.legal_basis).filter((entry) => typeof entry === "string")
          },
          setTitle: text(setTitle), theme: text(raw.theme),
          difficulty: numberOrText(raw.difficulty), publishedRate: numberOrText(raw.correct_rate),
          frequency: numberOrText(raw.frequency),
          ...roundFields(raw)
        });
        return;
      }
      const options = list(raw.options);
      if (options.length < 2 || !options.every((option) => typeof option === "string")) return;
      const answer = decimalInteger(raw.answer);
      if (!Number.isSafeInteger(answer) || answer < 1 || answer > options.length) return;
      const acceptedAnswers = acceptedChoiceNumbers(raw, options.length, answer);
      const explanation = {
        summary: text(raw.explanation?.summary),
        legal_basis: list(raw.explanation?.legal_basis).filter((entry) => typeof entry === "string")
      };
      const notes = new Map();
      for (const option of list(raw.explanation?.options)) {
        const no = decimalInteger(option?.no);
        if (!Number.isSafeInteger(no) || no < 1 || no > options.length) continue;
        notes.set(no, {
          correct: option.correct, text: text(option.text),
          wrong_part: text(option.wrong_part) || text(option.wrongPart), reason: text(option.reason)
        });
      }
      questions.set(String(id), {
        id: String(id), field: String(numberOrText(raw.field) ?? ""), fieldName: text(raw.field_name),
        stem: raw.question, options, answer, acceptedAnswers, explanation, notes, setTitle: text(setTitle), theme: text(raw.theme),
        difficulty: numberOrText(raw.difficulty), publishedRate: numberOrText(raw.correct_rate),
          frequency: numberOrText(raw.frequency),
        ...roundFields(raw)
      });
    }
    for (const set of list(data?.sets)) {
      for (const question of list(set?.questions)) add(question, set.title);
    }
    for (const question of list(data?.questions)) add(question);
    rounds.clear();
    for (const question of questions.values()) {
      if (!question.examRound) continue;
      const existing = rounds.get(question.examRound);
      if (!existing) {
        rounds.set(question.examRound, { id: question.examRound, year: question.examYear, count: 1 });
        continue;
      }
      existing.count++;
      if (!existing.year && question.examYear) existing.year = question.examYear;
    }
    if (rounds.size) {
      modes.set("round-choice", {
        title: "実施回別・択一",
        description: "選んだ実施回を、択一で練習する。",
        round: true
      });
      modes.set("round-ichi", {
        title: "実施回別・一問一答",
        description: "選んだ実施回を、○×で練習する。",
        round: true,
        ichi: true
      });
    }
  }

  function statementOptions(question) {
    if (isDescriptive(question) || !Array.isArray(question.options)) return [];
    const options = question.options.map((text) => text.trim().normalize("NFKC"));
    const countOrCombination = /^(?:[0-9一二三四五]+\s*(?:個|つ)|[ア-オa-e](?:\s*(?:と|・|、|及び)\s*[ア-オa-e])*)$/i;
    if (options.every((text) => countOrCombination.test(text))) return [];
    const numbersRemoved = options.map((text) => text.replace(/[0-9][0-9,.]*/g, "#"));
    if (numbersRemoved[0].includes("#") && numbersRemoved.every((text) => text === numbersRemoved[0])) return [];
    return [...question.notes].filter(([no, note]) =>
      no >= 1 && no <= options.length && Number.isInteger(no) && typeof note.correct === "boolean"
    ).map(([no]) => no);
  }

  function record(id) {
    const key = "answer:" + id;
    const saved = storage.read(key);
    if (saved === null) return null;
    const attempts = decimalInteger(saved?.attempts);
    const correct = decimalInteger(saved?.correct);
    const lastCorrect = saved?.lastCorrect;
    if (!Number.isSafeInteger(attempts) || attempts < 1 ||
        !Number.isSafeInteger(correct) || correct < 0 || correct > attempts ||
        typeof lastCorrect !== "boolean" || (lastCorrect ? correct === 0 : correct === attempts)) {
      storage.remove(key);
      return null;
    }
    // history は後から足した項目。旧形式（無い・壊れている）でも学習記録自体は読む。
    const history = Array.isArray(saved.history) && saved.history.length > 0 &&
      saved.history.every((entry) => typeof entry === "boolean")
      ? saved.history.slice(-10)
      : undefined;
    // answeredAt も後付け。日時が無い古い記録は学習状況の集計に残し、日別カレンダーには数えない。
    const answeredAt = answerTimes(saved.answeredAt);
    const loaded = { attempts, correct, lastCorrect };
    if (history) loaded.history = history;
    if (answeredAt.length) loaded.answeredAt = answeredAt;
    return loaded;
  }

  function answerTimes(value) {
    if (!Array.isArray(value)) return [];
    const now = Date.now();
    const times = [];
    for (const entry of value) {
      if (!Number.isSafeInteger(entry)) continue;
      if (entry < Date.UTC(2000, 0, 1) || entry > now + 86400000) continue;
      times.push(entry);
    }
    return times.slice(-240);
  }

  function saveAnswer(id, correct) {
    const old = record(id);
    if (old?.attempts === Number.MAX_SAFE_INTEGER) return;
    const history = [...(old?.history ?? []), Boolean(correct)].slice(-10);
    const answeredAt = [...(old?.answeredAt ?? []), Date.now()].slice(-240);
    storage.write("answer:" + id, {
      attempts: (old?.attempts ?? 0) + 1,
      correct: (old?.correct ?? 0) + Number(correct),
      lastCorrect: Boolean(correct),
      history,
      answeredAt
    });
    renderScorebar();
  }

  function renderScorebar() {
    let answered = 0;
    let attempts = 0;
    let correct = 0;
    let mastered = 0;
    for (const question of questions.values()) {
      const answer = record(question.id);
      if (!answer) continue;
      answered++;
      attempts += answer.attempts;
      correct += answer.correct;
      mastered += Number(answer.lastCorrect);
    }
    $("score-answered").textContent = String(answered);
    // 通算正答率は全解答回数。正答率・進捗率は最新解答1問につき1件で、レーダーと同じ定義。
    $("score-rate").textContent = attempts ? Math.round(correct / attempts * 100) + "%" : "—";
    if (!questions.size) {
      $("score-mastery").textContent = "—";
      $("score-progress").textContent = "—";
    } else {
      $("score-mastery").textContent = (answered ? Math.round(mastered / answered * 100) : 0) + "%";
      $("score-progress").textContent = Math.round(answered / questions.size * 100) + "%";
    }
  }

  function renderStats() {
    const stats = new Map(CONFIG.fields.map((field) => [String(field.id), { ...field, total: 0, answered: 0, correct: 0 }]));
    for (const question of questions.values()) {
      const stat = stats.get(question.field);
      if (!stat) continue;
      stat.total++;
      const answer = record(question.id);
      if (!answer) continue;
      stat.answered++;
      stat.correct += Number(answer.lastCorrect);
    }
    const rows = [...stats.values()];
    const rate = (part, whole) => whole ? Math.round(part / whole * 100) + "%" : "0%";
    $("field-stats").replaceChildren(...rows.map((stat, index) => {
      const row = node("tr");
      const heading = node("th", (index + 1) + "　" + stat.name);
      heading.scope = "row";
      row.append(heading, node("td", stat.answered + " / " + stat.total),
        node("td", rate(stat.correct, stat.answered)),
        node("td", rate(stat.answered, stat.total)));
      return row;
    }));
    const definition = "正答率 = 正解数 ÷ 解答済み数\n進捗率 = 解答済み数 ÷ 収録数";
    $("radar-note").textContent = rows.some((stat) => stat.answered)
      ? definition
      : "まだ学習データがありません\n" + definition;
    drawRadar(rows);
    renderScorebar();
    renderActivity();
  }

  function drawRadar(rows) {
    const canvas = $("radar");
    const ctx = canvas.getContext("2d");
    if (!ctx || rows.length < 3) return;
    const center = canvas.width / 2;
    const radius = center * .80;
    const point = (i, value) => {
      const angle = i * 2 * Math.PI / rows.length - Math.PI / 2;
      return [center + radius * value * Math.cos(angle), center + radius * value * Math.sin(angle)];
    };
    function polygon(values) {
      ctx.beginPath();
      values.forEach((value, i) => {
        const position = point(i, value);
        if (i === 0) ctx.moveTo(...position);
        else ctx.lineTo(...position);
      });
      ctx.closePath();
    }
    function fillSeries(values, fill) {
      polygon(values);
      ctx.fillStyle = fill;
      ctx.fill();
    }
    function strokeSeries(values, stroke) {
      polygon(values);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 4;
      ctx.stroke();
      ctx.fillStyle = stroke;
      values.forEach((value, i) => {
        ctx.beginPath();
        ctx.arc(...point(i, value), 5, 0, 2 * Math.PI);
        ctx.fill();
      });
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#cddad4";
    for (const scale of [.25, .5, .75, 1]) {
      polygon(rows.map(() => scale));
      ctx.stroke();
    }
    rows.forEach((_, i) => {
      ctx.beginPath();
      ctx.moveTo(center, center);
      ctx.lineTo(...point(i, 1));
      ctx.stroke();
    });
    // 軸番号と表の行順を揃え、分野が多い場合もラベルの重なりを避ける。
    ctx.font = "600 22px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#50635e";
    rows.forEach((_, i) => ctx.fillText(String(i + 1), ...point(i, 1.13)));
    if (!rows.some((stat) => stat.total > 0 || stat.answered > 0)) return;
    // 塗りを先、線を後。未解答の分野は正答率・進捗率とも0（中心）。
    const progress = rows.map((stat) => stat.total ? stat.answered / stat.total : 0);
    const accuracy = rows.map((stat) => stat.answered ? stat.correct / stat.answered : 0);
    fillSeries(progress, "#66666638");
    fillSeries(accuracy, CONFIG.theme + "38");
    strokeSeries(progress, "#666666");
    strokeSeries(accuracy, CONFIG.theme);
  }

  // 日別カレンダーは端末のローカル日付。毎日の問題の日付切替（日本時間）とは分ける。
  // 週の数は index.html の .activity-grid の aspect-ratio（18 / 7）と揃える。
  const activityWeeks = 18;

  function deviceDay(ms) {
    const date = new Date(ms);
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
  }

  function addDays(date, days) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
  }

  function dayKey(date) {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return date.getFullYear() + "-" + month + "-" + day;
  }

  function startOfWeek(date) {
    const day = date.getDay();
    const delta = day === 0 ? -6 : 1 - day;
    return addDays(date, delta);
  }

  function activityCounts() {
    const counts = new Map();
    for (const question of questions.values()) {
      const saved = record(question.id);
      if (!saved?.answeredAt) continue;
      for (const at of saved.answeredAt) {
        const key = dayKey(deviceDay(at));
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return counts;
  }

  function activityStreak(counts, today) {
    let cursor = counts.get(dayKey(today)) ? today : addDays(today, -1);
    if (!counts.get(dayKey(cursor))) return 0;
    let days = 0;
    while (counts.get(dayKey(cursor))) {
      days++;
      cursor = addDays(cursor, -1);
      if (days > 5000) break;
    }
    return days;
  }

  function heatLevel(count, max) {
    if (count <= 0) return 0;
    if (max <= 1) return 1;
    const step = count / max;
    if (step <= .25) return 1;
    if (step <= .5) return 2;
    if (step <= .75) return 3;
    return 4;
  }

  function renderActivity() {
    const summary = $("activity-summary");
    const months = $("activity-months");
    const grid = $("activity-grid");
    if (!summary || !months || !grid) return;
    const today = deviceDay(Date.now());
    const todayKey = dayKey(today);
    const counts = activityCounts();
    const weekStart = startOfWeek(today);
    const first = addDays(weekStart, -(activityWeeks - 1) * 7);
    let weekTotal = 0;
    for (let i = 0; i < 7; i++) weekTotal += counts.get(dayKey(addDays(weekStart, i))) ?? 0;
    const todayTotal = counts.get(todayKey) ?? 0;
    const streak = activityStreak(counts, today);
    const streakChip = node("span", "連続" + streak + "日");
    streakChip.title = "今日か昨日まで、途切れずに解いた日数";
    const todayChip = node("span", "今日" + todayTotal + "問");
    const weekChip = node("span", "今週" + weekTotal + "問");
    weekChip.title = "月曜から日曜";
    summary.replaceChildren(streakChip, todayChip, weekChip);
    const cells = [];
    let max = 0;
    for (let index = 0; index < activityWeeks * 7; index++) {
      const date = addDays(first, index);
      const key = dayKey(date);
      const count = key > todayKey ? 0 : (counts.get(key) ?? 0);
      if (count > max) max = count;
      cells.push({ date, key, count });
    }
    const monthNodes = [];
    const cellNodes = [];
    for (let week = 0; week < activityWeeks; week++) {
      let label = "";
      for (let day = 0; day < 7; day++) {
        const date = cells[week * 7 + day].date;
        if (date.getDate() === 1) label = (date.getMonth() + 1) + "月";
      }
      if (!label && week === 0) label = (cells[week * 7].date.getMonth() + 1) + "月";
      const month = node("span", label);
      if (label && week >= activityWeeks - 2) month.classList.add("edge");
      monthNodes.push(month);
    }
    for (const cell of cells) {
      const future = cell.key > todayKey;
      const level = future ? 0 : heatLevel(cell.count, max);
      const label = (cell.date.getMonth() + 1) + "月" + cell.date.getDate() + "日：" +
        (future ? "まだ来ていません" : cell.count + "問");
      const buttonCell = button("", () => {
        $("activity-detail").textContent = label;
      }, "heat lv-" + level + (cell.key === todayKey ? " is-today" : ""));
      buttonCell.title = label;
      buttonCell.setAttribute("aria-label", label);
      if (future) buttonCell.disabled = true;
      cellNodes.push(buttonCell);
    }
    months.replaceChildren(...monthNodes);
    grid.replaceChildren(...cellNodes);
    grid.setAttribute("aria-label",
      "直近約4か月の日別解答数。連続" + streak + "日、今日" + todayTotal + "問、今週" + weekTotal + "問");
  }

  function notice(message, focus = false) {
    $("practice-notice").textContent = message;
    $("practice-notice").hidden = !message;
    if (focus) $("practice-title").focus();
  }

  function fillPicker(info) {
    const select = $("field");
    select.replaceChildren();
    if (info.round) {
      $("picker-label").textContent = "実施回";
      $("picker-submit").textContent = "この回で練習";
      const ordered = [...rounds.values()].sort((a, b) => Number(a.id) - Number(b.id));
      for (const round of ordered) {
        const option = node("option", roundShortLabel(round));
        option.value = round.id;
        select.append(option);
      }
      return;
    }
    $("picker-label").textContent = "分野";
    $("picker-submit").textContent = "この分野で練習";
    for (const field of CONFIG.fields) {
      const option = node("option", field.name);
      option.value = String(field.id);
      select.append(option);
    }
  }

  function setPicker(mode) {
    selectedMode = mode;
    const info = mode ? modes.get(mode) : null;
    const picking = Boolean(info?.field || info?.round);
    $("field-form").hidden = !picking;
    if (picking) fillPicker(info);
    for (const control of $("modes").children) {
      if (control.hasAttribute("aria-pressed")) {
        control.setAttribute("aria-pressed", String(control.value === mode));
      }
    }
  }

  function openMode(id) {
    const info = modes.get(id);
    if (!info || (!info.field && !info.round)) {
      setPicker(null);
      start(id);
      return;
    }
    setPicker(id);
    notice(questions.size ? "" : emptyMessage);
    $("field").focus();
  }

  function sessionKey(mode, field) {
    return "session:" + mode + (field ? ":" + field : "");
  }

  function validQueuedItem(item, mode, field, ichi) {
    const question = isObject(item) ? questions.get(item.id) : undefined;
    if (!question || !selectorMatches(question, mode, field)) return false;
    if (item.retry != null && item.retry !== true && item.retry !== false) return false;
    if (isDescriptive(question)) return item.option == null && item.retry !== true;
    if (ichi) return statementOptions(question).includes(item.option);
    return item.option == null;
  }

  function validSession(session, mode, field) {
    if (!isObject(session) || session.mode !== mode || session.field !== field) return false;
    // 初版にはバージョンがない。以降は読み取れる形式を明示して扱う。
    if (session.version !== undefined && session.version !== sessionVersion) return false;
    const { items, position, correct, result } = session;
    // 再出題は各ID最大2回。日次は1問固定をやめ、同じ日付のあいだだけ続きを許す。
    if (!Array.isArray(items) || !items.length || items.length > questions.size * 2 ||
        !Number.isSafeInteger(position) || position < 0 || position > items.length ||
        !Number.isSafeInteger(correct) || correct < 0) return false;
    if (mode === "daily") {
      if (session.date !== localDay()) return false;
    } else if (session.date !== null) return false;

    const seen = new Map();
    const ichi = modes.get(mode)?.ichi === true;
    const choiceOnly = mode === "daily" || mode === "random-choice" || mode === "random-ichi";
    for (const item of items) {
      const question = questions.get(item?.id);
      if (!validQueuedItem(item, mode, field, ichi)) return false;
      if (choiceOnly && isDescriptive(question)) return false;
      const count = seen.get(item.id) ?? 0;
      if (count >= 2) return false;
      if (count === 0 ? item.retry === true : item.retry !== true) return false;
      seen.set(item.id, count + 1);
    }
    if (session.pendingRetries != null) {
      if (!Array.isArray(session.pendingRetries) || session.pendingRetries.length > questions.size) return false;
      const pendingIds = new Set();
      for (const entry of session.pendingRetries) {
        if (!isObject(entry) || !isObject(entry.item) || entry.item.retry !== true) return false;
        if (!Number.isSafeInteger(entry.insertAt) || entry.insertAt < 0) return false;
        if (!validQueuedItem(entry.item, mode, field, ichi)) return false;
        const question = questions.get(entry.item.id);
        if (!question || isDescriptive(question)) return false;
        if ((seen.get(entry.item.id) ?? 0) !== 1 || pendingIds.has(entry.item.id)) return false;
        pendingIds.add(entry.item.id);
      }
    }

    if (result === null) return correct <= position;
    if (position === items.length || !isObject(result)) return false;
    const item = items[position];
    const question = questions.get(item.id);
    if (isDescriptive(question)) {
      if (result.revealed !== true) return false;
      if (result.correct === undefined) return correct <= position;
      if (typeof result.correct !== "boolean") return false;
      const currentCorrect = Number(result.correct);
      return correct >= currentCorrect && correct - currentCorrect <= position;
    }
    if (typeof result.correct !== "boolean" || !Array.isArray(result.order)) return false;
    const choices = ichi ? [true, false] : question.options.map((_, index) => index + 1);
    if (result.order.length !== choices.length) return false;
    const order = new Set(result.order);
    if (order.size !== choices.length || !choices.every((choice) => order.has(choice)) || !order.has(result.value)) return false;
    const matched = ichi
      ? result.value === question.notes.get(item.option).correct
      : question.acceptedAnswers.includes(result.value);
    const currentCorrect = Number(result.correct);
    return result.correct === matched && correct >= currentCorrect &&
      correct - currentCorrect <= position;
  }

  function currentSession(mode, field = "") {
    const key = sessionKey(mode, field);
    const session = storage.read(key);
    if (session === null) return null;
    if (!validSession(session, mode, field)) {
      storage.remove(key);
      return null;
    }
    return { ...session, version: sessionVersion };
  }

  function resumeSession() {
    const key = storage.read("resume");
    if (key === null) return null;
    if (typeof key === "string") {
      const [, mode, field = ""] = key.split(":");
      const info = modes.get(mode);
      const validMode = mode === "daily" || modes.has(mode);
      const validField = info?.field ? fields.has(field) : info?.round ? rounds.has(field) : field === "";
      if (validMode && validField && key === sessionKey(mode, field)) {
        const session = currentSession(mode, field);
        if (session && session.position < session.items.length) return { key, session };
      }
    }
    storage.remove("resume");
    return null;
  }

  function createSession(mode, field, items, date = null) {
    return { version: sessionVersion, mode, field, items, date, position: 0, correct: 0, result: null };
  }

  // 間違えた問題は5問後に1回だけ戻す。5問分がまだ無い日次は、出題しながらその位置を待つ。
  function scheduleRetry(session, item) {
    if (item?.retry === true) return;
    const question = questions.get(item?.id);
    if (!question || isDescriptive(question)) return;
    const alreadyQueued = session.items.some((other, index) => index !== session.position && other.id === item.id);
    const alreadyPending = (session.pendingRetries || []).some((entry) => entry.item.id === item.id);
    if (alreadyQueued || alreadyPending) return;
    const retryItem = { id: item.id, retry: true };
    if (item.option != null) retryItem.option = item.option;
    const insertAt = session.position + 6;
    if (session.mode === "daily" && insertAt > session.items.length) {
      session.pendingRetries = [...(session.pendingRetries || []), { item: retryItem, insertAt }];
      return;
    }
    session.items.splice(Math.min(insertAt, session.items.length), 0, retryItem);
  }

  function unusedChoiceQuestions(session) {
    const used = new Set(session.items.map((entry) => entry.id));
    return [...questions.values()].filter((question) => !isDescriptive(question) && !used.has(question.id));
  }

  function takeDailyRetry(session, force) {
    const pending = session.pendingRetries;
    if (!Array.isArray(pending) || !pending.length) return null;
    let best = -1;
    for (let index = 0; index < pending.length; index++) {
      if (!force && pending[index].insertAt > session.items.length) continue;
      if (best < 0 || pending[index].insertAt < pending[best].insertAt) best = index;
    }
    if (best < 0) return null;
    const [entry] = pending.splice(best, 1);
    if (!pending.length) delete session.pendingRetries;
    return entry.item;
  }

  function appendDailyQuestion(session) {
    const retry = takeDailyRetry(session, unusedChoiceQuestions(session).length === 0);
    if (retry) {
      session.items.push(retry);
      return;
    }
    const pool = unusedChoiceQuestions(session);
    if (!pool.length) return;
    session.items.push({ id: shuffle(pool)[0].id });
  }

  function hasAnotherQuestion(session) {
    if (session.position + 1 < session.items.length) return true;
    if (session.mode !== "daily") return false;
    return unusedChoiceQuestions(session).length > 0 || Boolean(session.pendingRetries?.length);
  }

  function advanceSessionState(session) {
    if (session.position < session.items.length) {
      session.position++;
      session.result = null;
    }
    if (session.mode === "daily" && session.position >= session.items.length) appendDailyQuestion(session);
  }

  function advanceSession() {
    advanceSessionState(active.session);
    storeSession();
    renderQuiz(true);
  }

  // 選択肢を選んだ直後は result が残り、復元すると解説まで出た状態になる。
  // 自己評価前の記述式は途中なので、そのまま戻す。
  function settledResult(session) {
    const result = session.result;
    if (!isObject(result) || session.position >= session.items.length) return false;
    const question = questions.get(session.items[session.position].id);
    return !isDescriptive(question) || typeof result.correct === "boolean";
  }

  function skipSettledResult(session) {
    if (settledResult(session)) advanceSessionState(session);
    return session;
  }

  function sessionHasQuestion(session) {
    return session.position < session.items.length || hasAnotherQuestion(session);
  }

  function discardSession(key) {
    storage.remove(key);
    if (storage.read("resume") === key) storage.remove("resume");
  }

  // 復元時は解答済みの問題を出さず、次の未解答から再開する。続きが無ければ破棄する。
  function openSavedSession(mode, field = "") {
    const key = sessionKey(mode, field);
    const saved = currentSession(mode, field);
    if (!saved) return false;
    const session = skipSettledResult(saved);
    if (!sessionHasQuestion(session)) {
      discardSession(key);
      return false;
    }
    openSession(key, session);
    return true;
  }

  function attemptLabels(saved, question, result) {
    const settled = Boolean(result) && (!isDescriptive(question) || typeof result.correct === "boolean");
    const labels = [];
    if (saved) labels.push((settled ? saved.attempts : saved.attempts + 1) + "回目");
    labels.push("通算 " + (saved?.attempts ?? 0) + "回中" + (saved?.correct ?? 0) + "回正解");
    let previous = null;
    if (saved?.history?.length) {
      const past = settled ? saved.history.slice(0, -1) : saved.history;
      if (past.length) previous = past.at(-1);
    } else if (saved && !settled) {
      previous = saved.lastCorrect;
    }
    if (typeof previous === "boolean") labels.push("前回：" + (previous ? "正解" : "不正解"));
    if (saved?.history?.length) labels.push("直近 " + saved.history.map((ok) => (ok ? "○" : "×")).join(""));
    return labels;
  }

  function start(mode, field = "") {
    const key = sessionKey(mode, field);
    if (openSavedSession(mode, field)) return;
    const eligible = [...questions.values()].filter((question) => {
      if (!selectorMatches(question, mode, field)) return false;
      const info = modes.get(mode);
      if (!info?.field && !info?.round && isDescriptive(question)) return false;
      return true;
    });
    const items = shuffle(eligible).flatMap((question) => {
      if (isDescriptive(question)) return [{ id: question.id }];
      if (!modes.get(mode).ichi) return [{ id: question.id }];
      const options = statementOptions(question);
      return options.length ? [{ id: question.id, option: shuffle(options)[0] }] : [];
    });
    if (!items.length) {
      notice(questions.size ? "このモードで出題できる問題は順次追加中です" : emptyMessage);
      return;
    }
    openSession(key, createSession(mode, field, items));
  }

  function dailyQuestion() {
    const key = sessionKey("daily");
    if (openSavedSession("daily")) return;
    if (!questions.size) {
      notice(emptyMessage, true);
      return;
    }
    const date = localDay();
    // 日付変更は日本時間の午前0時。
    let hash = 2166136261;
    for (const letter of CONFIG.storagePrefix + date) hash = Math.imul(hash ^ letter.charCodeAt(0), 16777619);
    const ids = [...questions.values()].filter((question) => !isDescriptive(question)).map((question) => question.id).sort();
    if (!ids.length) {
      notice(emptyMessage, true);
      return;
    }
    const id = ids[(hash >>> 0) % ids.length];
    openSession(key, createSession("daily", "", [{ id }], date));
  }

  const asideKey = "session:aside";
  const asideOriginKey = "aside-origin";

  function modeTitle(session) {
    if (active?.aside && session === active.session) {
      const round = rounds.get(session.field);
      return "同じ論点の別の実施回" + (round ? " · " + roundShortLabel(round) : "");
    }
    if (session.mode === "daily") return "今日のランダム問題";
    const info = modes.get(session.mode);
    if (info?.round) {
      const round = rounds.get(session.field);
      if (round) return info.title + " · " + roundShortLabel(round);
    }
    return info.title;
  }

  function clearAside() {
    storage.remove(asideKey);
    storage.remove(asideOriginKey);
  }

  function storeSession() {
    if (active.aside) {
      storage.write(asideKey, active.session);
      storage.write(asideOriginKey, active.originKey);
      return;
    }
    clearAside();
    storage.write(active.key, active.session);
    storage.write("resume", active.key);
  }

  function presentQuiz() {
    $("home").hidden = true;
    $("home-nav").hidden = true;
    $("quiz").hidden = false;
    renderQuiz(true);
    syncFooter();
  }

  function openSession(key, session) {
    active = { key, session };
    storeSession();
    presentQuiz();
  }

  function showHome() {
    clearAside();
    active = null;
    $("quiz").hidden = true;
    $("home").hidden = false;
    $("home-nav").hidden = false;
    examSchedule();
    renderStats();
    const saved = resumeSession();
    const resume = $("resume");
    resume.hidden = !saved;
    if (saved) resume.textContent = "続きから · " + modeTitle(saved.session);
    syncFooter();
  }

  function footerPromptText(mode) {
    if (mode === "daily" || mode === "random-choice" || mode === "random-ichi") {
      return "ランダムから別の解き方をしたい人はこちら";
    }
    const title = modes.get(mode)?.title;
    if (!title) return "解き方を選べます";
    return title + "に飽きたら、こちらはどうですか";
  }

  function syncFooter() {
    const mode = active?.aside ? "" : (active?.session?.mode ?? "");
    $("footer-prompt").textContent = footerPromptText(mode);
    for (const id of ["random-choice", "random-ichi", "field-choice", "field-ichi", "round-choice", "round-ichi"]) {
      const link = $("nav-" + id);
      if (!link) continue;
      link.hidden = !modes.has(id) || id === mode;
    }
  }

  function makeExplanation(question, item, result) {
    const feedback = node("section", "", "feedback");
    feedback.setAttribute("aria-label", "答え合わせ");
    feedback.tabIndex = -1;
    const mark = $(result.correct ? "correct-mark" : "incorrect-mark").content.cloneNode(true);
    const choiceText = item.option == null ? choiceAnswerText(question, result.order) : null;
    const answer = choiceText
      ? choiceText.heading
      : "答えは " + (question.notes.get(item.option).correct ? "○（正しい）" : "×（誤り）");
    const verdict = node("h3", (result.correct ? "正解" : "不正解") + "　" + answer,
      "verdict " + (result.correct ? "ok" : "ng"));
    feedback.append(mark, verdict);
    if (choiceText?.note) feedback.append(node("p", choiceText.note));
    if (item.option == null && question.explanation.summary) {
      feedback.append(node("p", "解説本文の番号は、並べ替え前の肢番号です。", "muted"));
      feedback.append(richText(question.explanation.summary, "explanation-text"));
    }
    const notes = node("ul");
    const order = item.option == null ? result.order : [item.option];
    for (const [index, no] of order.entries()) {
      const note = question.notes.get(no);
      const line = node("li");
      // 肢の番号は問題側の表示（並べ替え後の「選択肢 N」）と統一する。
      const marks = [];
      if (item.option == null && question.acceptedAnswers.includes(no)) marks.push("正解");
      if (item.option == null && result.value === no) marks.push("あなたの選択");
      const label = item.option == null
        ? "選択肢 " + (index + 1) + (marks.length ? "（" + marks.join("・") + "）" : "")
        : "解説";
      line.append(node("strong", label));
      if (!note) {
        if (item.option == null) line.append(richText(question.options[no - 1], "explanation-text"));
        line.append(node("p", "この肢の解説は未登録です。", "muted"));
      } else {
        if (note.wrong_part) line.append(richText("×箇所　" + note.wrong_part, "explanation-text"));
        if (note.reason) line.append(richText("×理由　" + note.reason, "explanation-text"));
        if (note.text) line.append(richText(note.text, "explanation-text"));
      }
      notes.append(line);
    }
    if (notes.children.length) feedback.append(notes);
    const legalBasis = list(question.explanation.legal_basis);
    if (legalBasis.length) {
      const sources = node("ul");
      for (const text of legalBasis) sources.append(node("li", text));
      feedback.append(node("h3", "根拠条文・情報"), sources);
    }
    return feedback;
  }

  const feedbackCounts = new Map();
  let turnstileReady = null;

  async function feedbackRequest(path, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      return await fetch(FEEDBACK_API + path, {
        credentials: "omit", redirect: "error", signal: controller.signal, ...options
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  function votedKind(questionId) {
    const value = storage.read("feedback:" + questionId);
    return value === "good" || value === "bad" ? value : null;
  }

  function loadTurnstile() {
    if (window.turnstile) return Promise.resolve(window.turnstile);
    if (!turnstileReady) {
      turnstileReady = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.async = true;
        script.addEventListener("load", () => {
          if (window.turnstile) resolve(window.turnstile);
          else reject(new Error("Turnstile is unavailable."));
        });
        script.addEventListener("error", () => reject(new Error("Turnstile failed to load.")));
        document.head.append(script);
      });
    }
    return turnstileReady;
  }

  function makeFeedback(question) {
    const box = node("section", "", "qfeedback");
    box.setAttribute("aria-label", "この問題への評価と修正依頼");
    const row = node("div", "", "actions");
    const good = button("👍 Good", () => sendVote("good"), "btn");
    const bad = button("👎 Bad", () => sendVote("bad"), "btn");
    const open = button("内容修正を依頼", () => {
      form.hidden = !form.hidden;
      if (!form.hidden) prepareForm();
    }, "btn");
    const status = node("span", "", "fb-status muted");
    status.setAttribute("role", "status");
    row.append(good, bad, open, status);
    box.append(row);

    const form = node("form", "", "correction");
    form.hidden = true;
    const label = node("label", "修正してほしい内容を書いてください（1000字まで）");
    label.htmlFor = "correction-body";
    const textarea = node("textarea");
    textarea.id = "correction-body";
    textarea.maxLength = 1000;
    textarea.required = true;
    const widgetBox = node("div");
    const submit = node("button", "送信する", "btn primary");
    submit.type = "submit";
    const formMessage = node("p", "", "muted");
    formMessage.setAttribute("role", "status");
    form.append(label, textarea, widgetBox, submit, formMessage);
    box.append(form);

    let widgetId = null;
    let token = "";
    if (!TURNSTILE_SITE_KEY) {
      textarea.disabled = true;
      submit.disabled = true;
      formMessage.textContent = "現在、受付を準備中です。";
    } else {
      // Turnstile の確認が済むまでは送信できない。
      submit.disabled = true;
    }

    async function prepareForm() {
      if (!TURNSTILE_SITE_KEY || widgetId !== null || widgetBox.dataset.state) return;
      widgetBox.dataset.state = "loading";
      try {
        const turnstile = await loadTurnstile();
        widgetId = turnstile.render(widgetBox, {
          sitekey: TURNSTILE_SITE_KEY,
          callback: (value) => {
            token = value;
            submit.disabled = false;
          },
          "expired-callback": () => {
            token = "";
            submit.disabled = true;
          },
          "error-callback": () => {
            token = "";
            submit.disabled = true;
          }
        });
        widgetBox.dataset.state = "ready";
      } catch {
        widgetBox.dataset.state = "error";
        formMessage.textContent = "確認用の部品を読み込めませんでした。時間をおいてお試しください。";
      }
    }

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const body = textarea.value.trim();
      if (!body || !token || submit.disabled) return;
      submit.disabled = true;
      formMessage.textContent = "送信しています…";
      try {
        const response = await feedbackRequest("/v1/corrections", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            tool: CONFIG.tool, question_id: question.id, body, turnstile_token: token
          })
        });
        if (response.ok) {
          formMessage.textContent = "修正依頼を送りました。ありがとうございます。";
          textarea.value = "";
          textarea.disabled = true;
          return;
        }
        formMessage.textContent = response.status === 503
          ? "現在、受付を準備中です。"
          : response.status === 429
            ? "送信回数の上限に達しました。時間をおいてお試しください。"
            : "送信できませんでした。内容を確認して、もう一度お試しください。";
      } catch {
        formMessage.textContent = "送信できませんでした。通信状態を確認してください。";
      }
      // Turnstile のトークンは使い切りなので、失敗時はリセットして再確認してもらう。
      token = "";
      if (widgetId !== null && window.turnstile) {
        try {
          window.turnstile.reset(widgetId);
        } catch {
          // リセットできない場合は次の描画で作り直す。
        }
      }
    });

    function paint() {
      const counts = feedbackCounts.get(question.id);
      good.textContent = "👍 Good" + (counts ? " " + counts.good : "");
      bad.textContent = "👎 Bad" + (counts ? " " + counts.bad : "");
      const voted = votedKind(question.id);
      good.disabled = Boolean(voted);
      bad.disabled = Boolean(voted);
      good.setAttribute("aria-pressed", String(voted === "good"));
      bad.setAttribute("aria-pressed", String(voted === "bad"));
    }

    async function sendVote(kind) {
      if (votedKind(question.id)) return;
      good.disabled = true;
      bad.disabled = true;
      status.textContent = "";
      try {
        const response = await feedbackRequest("/v1/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tool: CONFIG.tool, question_id: question.id, kind })
        });
        if (!response.ok) throw new Error("Vote was rejected.");
        const data = await response.json();
        if (Number.isSafeInteger(data?.good) && Number.isSafeInteger(data?.bad)) {
          feedbackCounts.set(question.id, { good: data.good, bad: data.bad });
        }
        storage.write("feedback:" + question.id, kind);
        status.textContent = "評価を送りました。ありがとうございます。";
      } catch {
        status.textContent = "評価を送信できませんでした。";
      }
      paint();
    }

    paint();
    if (!feedbackCounts.has(question.id)) {
      feedbackRequest("/v1/feedback/counts?tool=" + encodeURIComponent(CONFIG.tool) +
          "&question_id=" + encodeURIComponent(question.id))
        .then(async (response) => {
          if (!response.ok) return;
          const data = await response.json();
          if (Number.isSafeInteger(data?.good) && Number.isSafeInteger(data?.bad)) {
            feedbackCounts.set(question.id, { good: data.good, bad: data.bad });
            paint();
          }
        })
        .catch(() => {
          // 件数が取得できなくても、問題表示と回答操作はそのまま使える。
        });
    }
    return box;
  }

  function makeDescriptiveReview(question) {
    const feedback = node("section", "", "feedback");
    feedback.setAttribute("aria-label", "模範解答");
    feedback.tabIndex = -1;
    feedback.append(node("h3", "模範解答"));
    if (question.modelAnswer) {
      feedback.append(richText(question.modelAnswer, "explanation-text"));
    }
    if (question.acceptableRange) {
      feedback.append(node("h3", "許容範囲"));
      feedback.append(richText(question.acceptableRange, "explanation-text"));
    }
    if (question.scoring) {
      feedback.append(node("h3", "採点ポイント"));
      feedback.append(richText(question.scoring, "explanation-text"));
    }
    if (question.explanation.summary) {
      feedback.append(node("h3", "解説"));
      feedback.append(richText(question.explanation.summary, "explanation-text"));
    }
    const legalBasis = list(question.explanation.legal_basis);
    if (legalBasis.length) {
      const sources = node("ul");
      for (const text of legalBasis) sources.append(node("li", text));
      feedback.append(node("h3", "根拠条文・情報"), sources);
    }
    return feedback;
  }

  function parseSessionKey(key) {
    if (typeof key !== "string" || !key.startsWith("session:")) return null;
    const rest = key.slice("session:".length);
    const colon = rest.indexOf(":");
    const mode = colon < 0 ? rest : rest.slice(0, colon);
    const field = colon < 0 ? "" : rest.slice(colon + 1);
    if (!mode || key !== sessionKey(mode, field)) return null;
    return { mode, field };
  }

  function topicTag(question) {
    return text(question?.theme).trim();
  }

  function fitsAsideMode(question, mode) {
    if (!question?.examRound || !rounds.has(question.examRound)) return false;
    if (isDescriptive(question)) return true;
    if (modes.get(mode)?.ichi) return statementOptions(question).length > 0;
    return Array.isArray(question.options) && question.options.length >= 2;
  }

  // 論点タグ（theme）が他の実施回にあればそれを使い、無ければ同じ分野で探す。
  function relatedCandidates(question) {
    const mode = active?.session?.mode;
    if (!question || !modes.get(mode)?.round) return [];
    const originRound = active.aside ? active.session.originRound : active.session.field;
    const blocked = new Set([originRound, question.examRound]);
    const seen = new Set(active.aside && Array.isArray(active.session.seen)
      ? active.session.seen.filter((id) => typeof id === "string")
      : []);
    seen.add(question.id);
    const pool = [];
    for (const candidate of questions.values()) {
      if (candidate.id === question.id || !fitsAsideMode(candidate, mode)) continue;
      if (blocked.has(candidate.examRound)) continue;
      pool.push(candidate);
    }
    const theme = topicTag(question);
    let matched = theme ? pool.filter((candidate) => topicTag(candidate) === theme) : [];
    if (!matched.length && question.field) {
      matched = pool.filter((candidate) => candidate.field === question.field);
    }
    if (!matched.length) return [];
    const fresh = matched.filter((candidate) => !seen.has(candidate.id));
    return fresh.length ? fresh : matched;
  }

  function asideItem(question, mode) {
    if (isDescriptive(question) || !modes.get(mode)?.ichi) return { id: question.id };
    const options = statementOptions(question);
    return options.length ? { id: question.id, option: shuffle(options)[0] } : null;
  }

  function openRelated(question) {
    if (!active || !modes.get(active.session.mode)?.round) return;
    const pool = relatedCandidates(question);
    if (!pool.length) return;
    const picked = shuffle(pool)[0];
    const item = asideItem(picked, active.session.mode);
    if (!item) return;
    const originKey = active.aside ? active.originKey : active.key;
    const originRound = active.aside ? active.session.originRound : active.session.field;
    const previous = active.aside && Array.isArray(active.session.seen) ? active.session.seen : [];
    const session = createSession(active.session.mode, picked.examRound, [item]);
    session.originRound = originRound;
    session.seen = [...previous, question.id, picked.id].filter((id) => typeof id === "string").slice(-40);
    active = { key: asideKey, session, aside: true, originKey };
    storeSession();
    presentQuiz();
  }

  function returnToOrigin() {
    const parsed = parseSessionKey(active?.originKey);
    clearAside();
    if (!parsed) {
      showHome();
      return;
    }
    const saved = currentSession(parsed.mode, parsed.field);
    if (!saved) {
      showHome();
      return;
    }
    openSession(sessionKey(parsed.mode, parsed.field), skipSettledResult(saved));
  }

  function asideRestorable(originKey, session) {
    const parsed = parseSessionKey(originKey);
    if (!parsed || !isObject(session)) return false;
    const info = modes.get(session.mode);
    if (!info?.round || session.mode !== parsed.mode) return false;
    if (session.originRound !== parsed.field || !rounds.has(parsed.field)) return false;
    if (typeof session.field !== "string" || !rounds.has(session.field) || session.field === session.originRound) return false;
    if (session.date !== null || !Array.isArray(session.items) || session.items.length !== 1) return false;
    if (!validSession(session, session.mode, session.field)) return false;
    return Boolean(currentSession(parsed.mode, parsed.field));
  }

  function openSavedAside() {
    const originKey = storage.read(asideOriginKey);
    const session = storage.read(asideKey);
    if (!asideRestorable(originKey, session)) {
      clearAside();
      return false;
    }
    active = {
      key: asideKey,
      session: { ...session, version: sessionVersion },
      aside: true,
      originKey
    };
    renderStats();
    presentQuiz();
    return true;
  }

  function awayBar() {
    const bar = node("div", "", "round-away");
    bar.append(button("最初に選んだ実施回に戻る", returnToOrigin, "btn"));
    return bar;
  }

  function fillRoundActions(actions, session, question, settled) {
    if (!active.aside) {
      const label = hasAnotherQuestion(session) ? "次の問題へ" : "結果を見る";
      actions.append(button(label, advanceSession, "btn primary"));
    }
    if (settled && modes.get(session.mode)?.round && relatedCandidates(question).length) {
      actions.append(button("同じ論点の別の実施回の問題へ", () => openRelated(question), "btn"));
    }
  }

  function renderQuiz(focusHeading = false) {
    const { session } = active;
    const quiz = $("quiz");
    const homeButton = button("練習トップへ", () => {
      showHome();
      $("practice-title").focus();
    });
    const heading = node("h2", modeTitle(session), "quiz-heading");
    heading.tabIndex = -1;
    const card = node("div", "", "card");
    card.append(heading);
    quiz.replaceChildren(homeButton, card);
    if (session.position >= session.items.length) {
      const actions = node("div", "", "actions");
      if (session.mode === "daily" && hasAnotherQuestion(session)) {
        card.append(node("p", session.correct + " / " + session.items.length + " 問正解"));
        actions.append(button("次の問題へ", advanceSession, "btn primary"));
        card.append(actions);
      } else {
        if (session.mode === "daily") card.append(node("p", "今日は全問解きました"));
        card.append(node("p", session.correct + " / " + session.items.length + " 問正解"));
        if (active.aside) {
          card.append(awayBar());
        } else if (session.mode !== "daily") {
          actions.append(button("もう一度練習する", () => start(session.mode, session.field), "btn primary"));
          card.append(actions);
        }
      }
      heading.focus();
      return;
    }

    const item = session.items[session.position];
    const question = questions.get(item.id);
    const result = session.result;
    const progress = node("progress");
    progress.max = session.items.length;
    progress.value = session.position + Number(Boolean(result));
    progress.setAttribute("aria-label", "練習の進捗");
    const saved = record(question.id);
    const rate = saved ? Math.round(saved.correct / saved.attempts * 100) + "%" : "未解答";
    const meta = node("div", "", "quiz-meta");
    const labels = [
      (session.position + 1) + " / " + session.items.length + " 問",
      fields.get(question.field)?.name ?? question.fieldName, question.setTitle,
      question.theme ? "論点：" + question.theme : "",
      "正答率（自分） " + rate
    ];
    meta.append(...labels.filter(Boolean).map((label) => node("span", label)));
    if (question.frequency != null && question.frequency !== "") {
      meta.append(node("span", "重要度（頻出度） " + question.frequency, "frequency"));
    }
    const difficulty = node("span", "難易度 ");
    if (Number.isInteger(question.difficulty) && question.difficulty >= 1 && question.difficulty <= 3) {
      difficulty.setAttribute("aria-label", "難易度 " + question.difficulty + " / 3");
      const stars = node("span", "", "difficulty-stars");
      stars.setAttribute("aria-hidden", "true");
      stars.append(node("span", "★".repeat(question.difficulty), "difficulty-filled"),
        node("span", "☆".repeat(3 - question.difficulty), "difficulty-empty"));
      difficulty.append(stars);
    } else {
      difficulty.append(String(question.difficulty ?? "未設定"));
    }
    meta.append(difficulty);
    if (question.publishedRate != null) {
      const published = question.publishedRate;
      const label = node("span", "想定正答率 " + (typeof published === "number" ? published + "%" : published), "published-rate");
      if (Number.isFinite(published)) {
        const meter = node("span", "", "rate-meter");
        meter.setAttribute("aria-hidden", "true");
        const fill = node("span", "", "rate-meter-fill");
        fill.style.width = Math.max(0, Math.min(100, published)) + "%";
        meter.append(fill);
        label.append(meter);
      }
      meta.append(label);
    }
    meta.append(...attemptLabels(saved, question, result).map((label) => node("span", label)));
    card.append(progress, meta, richText(item.option == null ? question.stem : question.options[item.option - 1], "stem"));
    if (item.option != null) {
      const details = node("details", "", "details");
      details.append(node("summary", "元の問題文を確認"), richText(question.stem, "explanation-text"));
      card.append(details);
    }
    if (isDescriptive(question)) {
      const draft = node("textarea", "", "answer-draft");
      draft.setAttribute("aria-label", "自分の解答（任意）");
      draft.placeholder = "自分の解答を書いてから、模範解答を見ることができます（未入力でも進めます）";
      if (typeof result?.draft === "string") draft.value = result.draft;
      card.append(draft);
      if (!result?.revealed) {
        const actions = node("div", "", "actions");
        actions.append(button("模範解答を見る", () => {
          if (session.result?.revealed) return;
          session.result = { revealed: true, draft: draft.value };
          storeSession();
          renderQuiz();
        }, "btn primary"));
        card.append(actions);
      } else {
        const feedback = makeDescriptiveReview(question);
        card.append(feedback);
        const actions = node("div", "", "actions");
        if (typeof result.correct !== "boolean") {
          const settle = (correct) => {
            if (typeof session.result?.correct === "boolean") return;
            session.result = { revealed: true, draft: draft.value, correct };
            session.correct += Number(correct);
            saveAnswer(question.id, correct);
            storeSession();
            renderQuiz();
          };
          actions.append(
            button("できた", () => settle(true), "btn primary"),
            button("できなかった", () => settle(false), "btn")
          );
        } else {
          const mark = $(result.correct ? "correct-mark" : "incorrect-mark").content.cloneNode(true);
          const verdict = node("h3", "自己評価　" + (result.correct ? "できた" : "できなかった"),
            "verdict " + (result.correct ? "ok" : "ng"));
          feedback.prepend(mark, verdict);
          fillRoundActions(actions, session, question, true);
          if (!focusHeading) feedback.focus();
        }
        if (actions.children.length) card.append(actions);
      }
      card.append(makeFeedback(question));
      if (active.aside) card.append(awayBar());
      if (focusHeading) heading.focus();
      return;
    }
    const choices = node("div", "", "choices");
    const order = result?.order ?? (item.option == null ? shuffle(question.options.map((_, i) => i + 1)) : [true, false]);
    const expected = item.option == null ? null : question.notes.get(item.option).correct;
    const choiceCorrect = (value) => item.option == null
      ? question.acceptedAnswers.includes(value)
      : value === expected;
    for (const [index, value] of order.entries()) {
      const label = item.option == null ? (index + 1) + ". " + question.options[value - 1] : (value ? "○ 正しい" : "× 誤り");
      const control = button(label, () => {
        if (session.result) return;
        const correct = choiceCorrect(value);
        session.result = { correct, value, order };
        session.correct += Number(correct);
        saveAnswer(question.id, correct);
        if (!correct && !active.aside) scheduleRetry(session, item);
        storeSession();
        renderQuiz();
      }, "btn choice");
      if (result) {
        control.disabled = true;
        if (choiceCorrect(value)) control.classList.add("right");
        else if (value === result.value) control.classList.add("wrong");
      }
      choices.append(control);
    }
    card.append(choices);
    if (result) {
      const feedback = makeExplanation(question, item, result);
      const actions = node("div", "", "actions");
      fillRoundActions(actions, session, question, true);
      card.append(feedback);
      if (actions.children.length) card.append(actions);
      if (!focusHeading) feedback.focus();
    }
    card.append(makeFeedback(question));
    if (active.aside) card.append(awayBar());
    if (focusHeading) heading.focus();
  }

  loadQuestions();
  $("book-subtitle").textContent = "『" + CONFIG.bookName + "』連動 練習サイト";
  $("book-name").textContent = "『" + CONFIG.bookName + "』";
  $("book-status").textContent = CONFIG.bookStatus;
  const bookLinks = [];
  if (Array.isArray(CONFIG.amazonLinks)) {
    for (const entry of CONFIG.amazonLinks) {
      const url = text(entry?.url).trim();
      if (url.startsWith("https://")) {
        bookLinks.push({
          url,
          label: text(entry?.label).trim() || "Amazonで書籍を見る",
          cover: entry?.cover
        });
      }
    }
  }
  if (!bookLinks.length) {
    const amazonUrl = text(CONFIG.amazonUrl).trim();
    if (amazonUrl.startsWith("https://")) {
      bookLinks.push({ url: amazonUrl, label: "Amazonで書籍を見る", cover: CONFIG.bookCover });
    }
  }
  for (const bookLink of bookLinks) {
    const link = node("a", "", "book-amazon");
    link.href = bookLink.url;
    link.target = "_blank";
    link.rel = "noopener";
    const cover = coverAddress(text(book.bookCover).trim() || bookLink.cover);
    if (cover) {
      const img = document.createElement("img");
      img.className = "book-cover";
      img.alt = "『" + CONFIG.bookName + "』の表紙";
      img.referrerPolicy = "no-referrer";
      const drop = () => img.remove();
      img.addEventListener("error", drop);
      img.addEventListener("load", () => {
        if (img.naturalWidth < 8 || img.naturalHeight < 8) drop();
      });
      img.src = cover;
      link.append(img);
    }
    link.append(node("span", bookLink.label));
    const line = node("p");
    line.append(link);
    $("book").append(line);
  }
  $("exam-name").textContent = CONFIG.examName;
  $("pass-line").textContent = CONFIG.passLine ?? "合格基準は未確認";
  for (const [label, url] of CONFIG.sources) {
    let address;
    try {
      address = new URL(url);
    } catch {
      continue;
    }
    if (address.protocol !== "https:") continue;
    const entry = node("li");
    const link = node("a", label);
    link.href = address.href;
    entry.append(link);
    $("sources").append(entry);
  }
  $("question-count").textContent = "収録 " + questions.size + " 問";
  if (rounds.size) $("modes").classList.add("has-rounds");
  for (const [id, mode] of modes) {
    const control = button(mode.title, () => openMode(id), "mode");
    control.append(node("span", mode.description));
    control.value = id;
    if (mode.field || mode.round) control.setAttribute("aria-pressed", "false");
    $("modes").append(control);
  }
  $("field-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (selectedMode) start(selectedMode, $("field").value);
  });
  $("daily").addEventListener("click", dailyQuestion);
  $("daily").disabled = false;
  $("resume").addEventListener("click", () => {
    const saved = resumeSession();
    if (!saved) {
      showHome();
      return;
    }
    if (saved.session.mode === "daily") dailyQuestion();
    else start(saved.session.mode, saved.session.field);
  });
  $("home-link").addEventListener("click", (event) => {
    if (!active) return;
    event.preventDefault();
    showHome();
    $("practice-title").focus();
  });
  $("nav-top").addEventListener("click", (event) => {
    event.preventDefault();
    if (active) showHome();
    window.scrollTo(0, 0);
  });
  for (const id of ["random-choice", "random-ichi", "field-choice", "field-ichi", "round-choice", "round-ichi"]) {
    const link = $("nav-" + id);
    if (!link || !modes.has(id)) continue;
    link.hidden = false;
    link.addEventListener("click", (event) => {
      event.preventDefault();
      // 途中で移動してもセッションは消さない。続きからは再開できる。
      if (active) showHome();
      openMode(id);
      if (modes.get(id).field || modes.get(id).round) $("practice").scrollIntoView({ block: "start" });
    });
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !active) showHome();
  });
  setInterval(examSchedule, 60000);
  notice(questions.size ? "" : emptyMessage);
  if (!openSavedAside()) showHome();
});
