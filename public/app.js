const $ = (selector) => document.querySelector(selector);
const form = $("#speech-form");
const note = $("#note");
const isStaticDemo = window.location.hostname.endsWith("github.io");
const apiBaseUrl = isStaticDemo ? "https://gate.godearth.org:8444" : "";
const durationButtons = [...document.querySelectorAll("[data-duration]")];
const customDurationButton = $("#custom-duration-button");
const customDurationRow = $("#custom-duration-row");
const customDurationInput = $("#custom-duration");
const audienceSelect = $("#audience");
const customAudienceInput = $("#custom-audience");
const themeToggle = $("#theme-toggle");
let duration = 3;
let currentSpeech = null;

function applyTheme(theme, persist = false) {
  const isLight = theme === "light";
  document.documentElement.dataset.theme = isLight ? "light" : "dark";
  themeToggle.setAttribute("aria-pressed", String(isLight));
  themeToggle.setAttribute("aria-label", isLight ? "Включить тёмную тему" : "Включить светлую тему");
  themeToggle.querySelector(".theme-icon").textContent = isLight ? "☾" : "☀";
  themeToggle.querySelector(".theme-label").textContent = isLight ? "Тёмная" : "Светлая";
  document.querySelector('meta[name="theme-color"]').content = isLight ? "#f4f2ec" : "#0c0f0e";
  if (persist) {
    try { localStorage.setItem("cicero-theme", isLight ? "light" : "dark"); } catch {}
  }
}

applyTheme(document.documentElement.dataset.theme);
themeToggle.addEventListener("click", () => {
  applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", true);
});

const exampleNote = `На встрече мы обсуждали проблему: после созвона решения остаются в автопротоколе, но редко доходят до людей, которые должны их поддержать. Автор тратит время, чтобы вручную превращать заметки в презентацию или сообщение руководителю.

Предлагаем функцию «Подготовить выступление». Пользователь открывает заметку, выбирает аудиторию, цель и регламент. Система находит главный тезис, выстраивает аргументы и собирает сценарий с таймингом. Ключевые фразы выделены, а ремарки подсказывают, где сделать паузу или перейти к демонстрации.

Главный момент демонстрации — кнопка «Сократить до 90 секунд». Если регламент изменился перед выступлением, система убирает второстепенные блоки, но сохраняет ключевой аргумент и следующий шаг. Для первой версии достаточно работать с одной открытой заметкой и показывать, какие части сценария обязательны, а какие можно сократить.`;

const demoTemplates = {
  hook: (subject) => `Представьте: встреча закончилась, решение принято, но уже на следующий день каждый пересказывает его по-своему. ${subject}`,
  problem: (audience) => `Для ${audience.toLowerCase()} это означает не просто лишний текст — теряется смысл решения и тот самый момент, когда его можно было поддержать.`,
  solution: (goal) => `Мы предлагаем превратить заметку в управляемое выступление. Система понимает, что наша цель — ${goal.toLowerCase()}, — и перестраивает материал под неё.`,
  demo: () => `Покажу на одном исходнике. Мы задаём аудиторию и три минуты — и получаем не пересказ, а маршрут: зацепка, аргумент, доказательство и конкретный финал. А теперь представим, что регламент сократили до девяноста секунд. Один клик — и остаётся только то, без чего идея не работает.`,
  proof: () => `Ценность видна в редакторских решениях: обязательные блоки отделены от тех, которыми можно пожертвовать, а каждое изменение сразу отражается на времени.`,
  close: () => `Следующий шаг — дать нескольким людям подготовить по реальной рабочей заметке два выступления для разных аудиторий и проверить: стали ли они быстрее находить главную мысль и увереннее укладываться в регламент.`
};

function cleanSubject(text) {
  const sentence = text.replace(/\s+/g, " ").split(/[.!?]/)[0].trim();
  return sentence ? `В исходной заметке это звучит так: ${sentence.toLowerCase()}.` : "";
}

function distributeTimes(totalSeconds, count) {
  const weights = count === 4 ? [0.18, 0.27, 0.38, 0.17] : [0.13, 0.2, 0.23, 0.2, 0.13, 0.11];
  let cursor = 0;
  return weights.map((weight, index) => {
    const start = cursor;
    const end = index === weights.length - 1 ? totalSeconds : cursor + Math.round(totalSeconds * weight);
    cursor = end;
    return [start, end];
  });
}

function buildDemoSpeech(input, short = false) {
  const total = short ? 90 : Math.round(input.duration * 60);
  const compact = short || total <= 100;
  const definitions = compact
    ? [
        ["Зацепка", demoTemplates.hook(cleanSubject(input.note)), "Начните без приветствия — сразу с узнаваемой ситуации.", "встреча закончилась, решение принято", "core"],
        ["Решение", demoTemplates.solution(input.goal), "Сделайте паузу перед формулировкой решения.", "превратить заметку в управляемое выступление", "core"],
        ["Демо", demoTemplates.demo(), "Покажите смену регламента прямо на экране.", "остаётся только то, без чего идея не работает", "core"],
        ["Финал", demoTemplates.close(), "Закончите конкретным предложением, не благодарностью.", "дать нескольким людям подготовить два выступления", "core"]
      ]
    : [
        ["Зацепка", demoTemplates.hook(cleanSubject(input.note)), "Выдержите короткую паузу после первой фразы.", "встреча закончилась, решение принято", "core"],
        ["Проблема", demoTemplates.problem(input.audience), "Говорите о последствиях, а не о функции.", "теряется смысл решения", "core"],
        ["Решение", demoTemplates.solution(input.goal), "Здесь впервые покажите название идеи.", "превратить заметку в управляемое выступление", "core"],
        ["Демо", demoTemplates.demo(), "Переключитесь на экран и не пересказывайте интерфейс.", "остаётся только то, без чего идея не работает", "core"],
        ["Доказательство", demoTemplates.proof(), "Этот блок можно убрать при сокращении регламента.", "обязательные блоки отделены", "optional"],
        ["Финал", demoTemplates.close(), "Закончите конкретным предложением, не благодарностью.", "дать нескольким людям подготовить два выступления", "core"]
      ];
  const times = distributeTimes(total, definitions.length);

  return {
    title: compact ? "От заметки к сути за 90 секунд" : "Решение не должно оставаться в протоколе",
    thesis: `Рабочая заметка становится выступлением, настроенным на аудиторию «${input.audience}» и цель «${input.goal.toLowerCase()}».`,
    estimatedSeconds: total,
    warnings: ["В заметке нет результата пользовательского теста — добавьте его после первой проверки гипотезы."],
    sections: definitions.map((section, index) => ({
      id: `${section[0].toLowerCase()}-${index}`,
      start: times[index][0], end: times[index][1], label: section[0], text: section[1],
      direction: section[2], keyPhrase: section[3], priority: section[4]
    }))
  };
}

function formatTime(seconds) {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]);
}

function highlight(text, phrase) {
  const safeText = escapeHtml(text);
  const safePhrase = escapeHtml(phrase || "");
  if (!safePhrase) return safeText;
  const at = safeText.toLowerCase().indexOf(safePhrase.toLowerCase());
  if (at < 0) return safeText;
  return `${safeText.slice(0, at)}<mark>${safeText.slice(at, at + safePhrase.length)}</mark>${safeText.slice(at + safePhrase.length)}`;
}

function countWords(speech) {
  return speech.sections.reduce((sum, section) => sum + section.text.trim().split(/\s+/).length, 0);
}

function renderSpeech(speech, mode) {
  currentSpeech = speech;
  $("#empty-state").classList.add("hidden");
  $("#loading-state").classList.add("hidden");
  $("#result").classList.remove("hidden");
  $("#result-mode").textContent = mode === "model" ? "Сценарий модели" : "Демо-сценарий";
  $("#result-title").textContent = speech.title;
  $("#result-thesis").textContent = speech.thesis;
  $("#result-time").textContent = formatTime(speech.estimatedSeconds);
  $("#result-words").textContent = countWords(speech);
  $("#shorten-button").classList.toggle("hidden", speech.estimatedSeconds <= 90);

  const warnings = (speech.warnings || []).filter(Boolean);
  $("#warning-box").classList.toggle("hidden", !warnings.length);
  $("#warning-text").textContent = warnings.join(" ");

  $("#timeline").innerHTML = speech.sections.map((section) => `
    <article class="speech-block ${section.priority === "optional" ? "optional" : ""}" data-id="${escapeHtml(section.id)}">
      <div class="block-time">${formatTime(section.start)}<br>—<br>${formatTime(section.end)}</div>
      <div class="block-body">
        <div class="block-heading">
          <span class="block-label">${escapeHtml(section.label)}</span>
          ${section.priority === "optional" ? '<span class="optional-chip">можно сократить</span>' : ""}
        </div>
        <p class="block-text">${highlight(section.text, section.keyPhrase)}</p>
        ${section.direction ? `<p class="direction">${escapeHtml(section.direction)}</p>` : ""}
      </div>
    </article>
  `).join("");

  if (window.innerWidth < 901) $("#preview-panel").scrollIntoView({ behavior: "smooth", block: "start" });
}

function getInput() {
  const audience = audienceSelect.value === "custom" ? customAudienceInput.value.trim() : audienceSelect.value;
  return {
    note: note.value.trim(),
    audience,
    goal: $("#goal").value,
    duration,
    tone: form.elements.tone.value
  };
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 2200);
}

async function requestSpeech(input) {
  const response = await fetch(`${apiBaseUrl}/api/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return { mode: result.mode, speech: result.speech || buildDemoSpeech(input) };
}

async function checkMode() {
  try {
    const response = await fetch(`${apiBaseUrl}/api/status`);
    const status = await response.json();
    $("#mode-pill").classList.add(status.mode);
    $("#mode-pill b").textContent = status.mode === "model" ? `Модель · ${status.model}` : "Демо-режим";
  } catch {
    $("#mode-pill").classList.add("demo");
    $("#mode-pill b").textContent = isStaticDemo ? "Pages · резервный демо-режим" : "Локальный режим";
  }
}

note.addEventListener("input", () => { $("#char-count").textContent = note.value.length.toLocaleString("ru-RU"); });
$("#example-button").addEventListener("click", () => {
  note.value = exampleNote;
  note.dispatchEvent(new Event("input"));
  note.focus();
});

durationButtons.forEach((button) => button.addEventListener("click", () => {
  duration = Number(button.dataset.duration);
  durationButtons.forEach((item) => item.classList.toggle("active", item === button));
  customDurationButton.classList.remove("active");
  customDurationButton.setAttribute("aria-expanded", "false");
  customDurationRow.classList.add("hidden");
  customDurationInput.disabled = true;
}));

audienceSelect.addEventListener("change", () => {
  const isCustom = audienceSelect.value === "custom";
  customAudienceInput.classList.toggle("hidden", !isCustom);
  customAudienceInput.disabled = !isCustom;
  customAudienceInput.required = isCustom;
  if (isCustom) customAudienceInput.focus();
});

customDurationButton.addEventListener("click", () => {
  durationButtons.forEach((item) => item.classList.remove("active"));
  customDurationButton.classList.add("active");
  customDurationButton.setAttribute("aria-expanded", "true");
  customDurationRow.classList.remove("hidden");
  customDurationInput.disabled = false;
  duration = Number(customDurationInput.value);
  customDurationInput.focus();
  customDurationInput.select();
});

customDurationInput.addEventListener("input", () => {
  const value = Number(customDurationInput.value);
  if (Number.isFinite(value) && value > 0) duration = value;
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = getInput();
  if (!input.note) return note.focus();

  $("#empty-state").classList.add("hidden");
  $("#result").classList.add("hidden");
  $("#loading-state").classList.remove("hidden");
  $("#generate-button").disabled = true;

  const loadingMessages = ["Ищем главный конфликт и сильный финал…", "Отделяем обязательное от сокращаемого…", "Сверяем речь с регламентом…"];
  let index = 0;
  const timer = setInterval(() => { $("#loading-copy").textContent = loadingMessages[++index % loadingMessages.length]; }, 900);

  try {
    const result = await requestSpeech(input);
    renderSpeech(result.speech, result.mode);
  } catch (error) {
    renderSpeech(buildDemoSpeech(input), "demo");
    showToast(`Модель недоступна — показан демо-сценарий`);
    console.error(error);
  } finally {
    clearInterval(timer);
    $("#generate-button").disabled = false;
  }
});

$("#shorten-button").addEventListener("click", async () => {
  document.querySelectorAll(".speech-block.optional").forEach((block) => block.classList.add("removing"));
  const input = { ...getInput(), duration: 1.5 };
  $("#shorten-button").disabled = true;
  $("#shorten-button").textContent = "Сжимаем…";
  try {
    const result = await requestSpeech(input);
    renderSpeech(result.speech, result.mode);
    showToast("Сценарий пересобран под 90 секунд");
  } catch (error) {
    renderSpeech(buildDemoSpeech(input, true), "demo");
    showToast("Модель недоступна — показан демо-сценарий");
    console.error(error);
  } finally {
    $("#shorten-button").disabled = false;
    $("#shorten-button").textContent = "Сжать до 90 секунд";
  }
});

$("#restart-button").addEventListener("click", () => {
  form.scrollIntoView({ behavior: "smooth", block: "start" });
  note.focus();
});

$("#copy-button").addEventListener("click", async () => {
  if (!currentSpeech) return;
  const text = [currentSpeech.title, currentSpeech.thesis, ...currentSpeech.sections.map((section) => `${formatTime(section.start)}–${formatTime(section.end)} · ${section.label}\n${section.text}\n[${section.direction}]`)].join("\n\n");
  await navigator.clipboard.writeText(text);
  showToast("Сценарий скопирован");
});

checkMode();
