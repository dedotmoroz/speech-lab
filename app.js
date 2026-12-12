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
let currentSpeechMode = "model";
let isEditingSpeech = false;
let currentAudioUrl = null;
let audioCapabilities = { enabled: false, provider: null, model: null };
let voiceRecorder = null;
let voiceStream = null;
let voiceChunks = [];
let voiceRecordingStartedAt = 0;
let voiceRecordingTimer = null;
let voiceSampleBlob = null;
let voiceSampleUrl = null;
let voiceSampleSeconds = 0;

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

function clearAudio() {
  const player = $("#speech-audio");
  player.pause();
  player.removeAttribute("src");
  player.load();
  $("#audio-player").classList.add("hidden");
  $("#audio-duration").textContent = "Определяем длительность…";
  if (currentAudioUrl) URL.revokeObjectURL(currentAudioUrl);
  currentAudioUrl = null;
}

function updateAudioButtonState() {
  $("#audio-button").disabled = isEditingSpeech || !audioCapabilities.enabled || !$("#voice-select").value;
}

function renderSpeech(speech, mode) {
  clearAudio();
  currentSpeech = speech;
  currentSpeechMode = mode;
  isEditingSpeech = false;
  $("#empty-state").classList.add("hidden");
  $("#loading-state").classList.add("hidden");
  $("#result").classList.remove("hidden");
  $("#result").classList.remove("speech-editing");
  $("#edit-speech-button").textContent = "Редактировать речь";
  $("#cancel-speech-edit-button").classList.add("hidden");
  $("#copy-button").disabled = false;
  $("#result-mode").textContent = mode === "model" ? "Сценарий модели" : "Демо-сценарий";
  $("#result-title").textContent = speech.title;
  $("#result-thesis").textContent = speech.thesis;
  $("#result-time").textContent = formatTime(speech.estimatedSeconds);
  $("#result-words").textContent = countWords(speech);
  $("#shorten-button").classList.toggle("hidden", speech.estimatedSeconds <= 90);
  $("#shorten-button").disabled = false;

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

  updateAudioButtonState();

  if (window.innerWidth < 901) $("#preview-panel").scrollIntoView({ behavior: "smooth", block: "start" });
}

function startSpeechEditing() {
  if (!currentSpeech || isEditingSpeech) return;
  clearAudio();
  isEditingSpeech = true;
  $("#result").classList.add("speech-editing");
  $("#edit-speech-button").textContent = "Сохранить правки";
  $("#cancel-speech-edit-button").classList.remove("hidden");
  $("#copy-button").disabled = true;
  $("#shorten-button").disabled = true;

  document.querySelectorAll(".speech-block").forEach((block, index) => {
    const section = currentSpeech.sections[index];
    const text = block.querySelector(".block-text");
    const editor = document.createElement("textarea");
    editor.className = "block-editor";
    editor.value = section.text;
    editor.setAttribute("aria-label", `Текст блока «${section.label}»`);
    text.replaceWith(editor);
  });

  updateAudioButtonState();
  document.querySelector(".block-editor")?.focus();
}

function saveSpeechEdits() {
  const editors = [...document.querySelectorAll(".block-editor")];
  const texts = editors.map((editor) => editor.value.trim());
  const emptyIndex = texts.findIndex((text) => !text);
  if (emptyIndex >= 0) {
    showToast("Текст блока не может быть пустым");
    editors[emptyIndex].focus();
    return;
  }

  texts.forEach((text, index) => {
    const section = currentSpeech.sections[index];
    section.text = text;
    if (section.keyPhrase && !text.toLowerCase().includes(section.keyPhrase.toLowerCase())) section.keyPhrase = "";
  });

  renderSpeech(currentSpeech, currentSpeechMode);
  showToast("Правки сохранены — можно озвучивать");
}

function cancelSpeechEditing() {
  if (!isEditingSpeech) return;
  renderSpeech(currentSpeech, currentSpeechMode);
  showToast("Изменения отменены");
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

async function requestAudio() {
  const response = await fetch(`${apiBaseUrl}/api/speak`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      speech: {
        title: currentSpeech.title,
        sections: currentSpeech.sections.map(({ text }) => ({ text }))
      },
      voiceId: $("#voice-select").value,
      tone: getInput().tone
    })
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(result.error || "Не удалось создать аудио");
  }
  return response.blob();
}

function voiceCaption(voice) {
  const parts = [voice.gender, voice.accent].filter(Boolean);
  return parts.length ? `${voice.name} · ${parts.join(", ")}` : voice.name;
}

async function loadVoices(preferredVoiceId = "") {
  const select = $("#voice-select");
  const response = await fetch(`${apiBaseUrl}/api/voices`);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Не удалось загрузить голоса");

  const personal = result.voices.filter((voice) => voice.personal);
  const standard = result.voices.filter((voice) => !voice.personal).slice(0, 12);
  select.replaceChildren();

  if (personal.length) {
    const group = document.createElement("optgroup");
    group.label = "Мои голоса";
    personal.forEach((voice) => group.append(new Option(voiceCaption(voice), voice.id)));
    select.append(group);
  }
  if (standard.length) {
    const group = document.createElement("optgroup");
    group.label = "Стандартные голоса";
    standard.forEach((voice) => group.append(new Option(voiceCaption(voice), voice.id)));
    select.append(group);
  }
  if (preferredVoiceId && [...select.options].some((option) => option.value === preferredVoiceId)) {
    select.value = preferredVoiceId;
  }

  $("#audio-note").textContent = personal.length
    ? "Выбранный голос прочитает только текст выступления — без таймкодов и ремарок. Аудио создано ИИ."
    : "Клон голоса автора ещё не создан. Пока можно проверить функцию на стандартном голосе ElevenLabs.";
  updateAudioButtonState();
  return personal.length;
}

function configureVoiceCloning() {
  const supported = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  const enabled = Boolean(audioCapabilities.voiceCloningEnabled && supported);
  $("#voice-recorder").classList.toggle("hidden", !enabled);
  if (!audioCapabilities.voiceCloningEnabled) {
    $("#voice-setup-description").textContent = "Создание голоса в этом окне отключено на сервере. Можно создать клон в ElevenLabs и затем обновить список.";
  } else if (!supported) {
    $("#voice-setup-description").textContent = "Этот браузер не поддерживает запись с микрофона. Создайте голос в ElevenLabs и затем обновите список.";
  }
}

function setVoiceSetupOpen(isOpen) {
  $("#voice-setup-panel").classList.toggle("hidden", !isOpen);
  $("#voice-setup-button").setAttribute("aria-expanded", String(isOpen));
  $("#voice-setup-button .voice-setup-button-label").textContent = isOpen
    ? "Скрыть настройку голоса"
    : "Задать свой голос";
}

async function checkMode() {
  try {
    const response = await fetch(`${apiBaseUrl}/api/status`);
    const status = await response.json();
    audioCapabilities = status.audio || audioCapabilities;
    configureVoiceCloning();
    $("#mode-pill").classList.add(status.mode);
    $("#mode-pill b").textContent = status.mode === "model" ? `Модель · ${status.model}` : "Демо-режим";
    if (audioCapabilities.enabled) await loadVoices();
    else $("#audio-note").textContent = "Добавьте ELEVENLABS_API_KEY, чтобы включить озвучивание.";
  } catch {
    $("#mode-pill").classList.add("demo");
    $("#mode-pill b").textContent = isStaticDemo ? "Pages · резервный демо-режим" : "Локальный режим";
    $("#audio-note").textContent = "Озвучивание сейчас недоступно.";
    configureVoiceCloning();
  }
}

function preferredRecordingMimeType() {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || "";
}

function stopVoiceStream() {
  voiceStream?.getTracks().forEach((track) => track.stop());
  voiceStream = null;
}

function updateVoiceCloneButton() {
  const hasName = $("#voice-name").value.trim().length >= 2;
  const hasConsent = $("#voice-consent").checked;
  const longEnough = voiceSampleBlob && voiceSampleSeconds >= 10;
  const isRecording = voiceRecorder?.state === "recording";
  $("#create-voice-button").disabled = !(hasName && hasConsent && longEnough) || isRecording;
}

function updateVoiceRecordingTimer() {
  const elapsed = Math.min(120, Math.floor((Date.now() - voiceRecordingStartedAt) / 1000));
  $("#voice-recording-time").textContent = `${formatTime(elapsed)} / 2:00`;
  if (elapsed >= 120 && voiceRecorder?.state === "recording") voiceRecorder.stop();
}

function clearVoiceSample() {
  if (voiceSampleUrl) URL.revokeObjectURL(voiceSampleUrl);
  voiceSampleUrl = null;
  voiceSampleBlob = null;
  voiceSampleSeconds = 0;
  const player = $("#voice-sample-audio");
  player.pause();
  player.removeAttribute("src");
  player.load();
  player.classList.add("hidden");
  updateVoiceCloneButton();
}

async function startVoiceRecording() {
  if (!audioCapabilities.voiceCloningEnabled) return showToast("Создание голосов отключено на этом сервере");
  clearVoiceSample();
  try {
    voiceStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
    const mimeType = preferredRecordingMimeType();
    voiceRecorder = mimeType ? new MediaRecorder(voiceStream, { mimeType }) : new MediaRecorder(voiceStream);
    voiceChunks = [];
    voiceRecordingStartedAt = Date.now();
    voiceRecorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) voiceChunks.push(event.data);
    });
    voiceRecorder.addEventListener("stop", () => {
      clearInterval(voiceRecordingTimer);
      voiceRecordingTimer = null;
      voiceSampleSeconds = Math.max(1, Math.round((Date.now() - voiceRecordingStartedAt) / 1000));
      voiceSampleBlob = new Blob(voiceChunks, { type: voiceRecorder.mimeType || mimeType || "audio/webm" });
      voiceSampleUrl = URL.createObjectURL(voiceSampleBlob);
      $("#voice-sample-audio").src = voiceSampleUrl;
      $("#voice-sample-audio").classList.remove("hidden");
      $("#record-voice-button").classList.remove("recording");
      $("#record-voice-button .record-label").textContent = "Записать заново";
      $("#voice-recording-status").textContent = voiceSampleSeconds < 10
        ? `Запись длится ${formatTime(voiceSampleSeconds)} — нужно не меньше 10 секунд.`
        : `Образец готов: ${formatTime(voiceSampleSeconds)}. Прослушайте его перед отправкой.`;
      stopVoiceStream();
      updateVoiceCloneButton();
    }, { once: true });
    voiceRecorder.start(250);
    $("#record-voice-button").classList.add("recording");
    $("#record-voice-button .record-label").textContent = "Остановить запись";
    $("#voice-recording-status").textContent = "Идёт запись. Говорите естественно, без музыки и посторонних голосов.";
    updateVoiceRecordingTimer();
    voiceRecordingTimer = setInterval(updateVoiceRecordingTimer, 250);
    updateVoiceCloneButton();
  } catch (error) {
    stopVoiceStream();
    $("#voice-recording-status").textContent = "Не удалось получить доступ к микрофону. Разрешите его в настройках браузера и повторите попытку.";
    showToast("Микрофон недоступен");
    console.error(error);
  }
}

async function createVoiceClone() {
  if (!voiceSampleBlob || voiceSampleSeconds < 10 || !$("#voice-consent").checked) return;
  const button = $("#create-voice-button");
  const name = $("#voice-name").value.trim();
  button.disabled = true;
  button.textContent = "Создаём голос…";
  $("#voice-recording-status").textContent = "Передаём образец в ElevenLabs. Это может занять несколько секунд…";
  try {
    const response = await fetch(`${apiBaseUrl}/api/voices/clone?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: {
        "content-type": voiceSampleBlob.type || "audio/webm",
        "x-voice-consent": "true"
      },
      body: voiceSampleBlob
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Не удалось создать голос");
    await loadVoices(result.voiceId);
    $("#voice-recording-status").textContent = result.requiresVerification
      ? "Голос добавлен, но ElevenLabs запросил дополнительную проверку. Завершите её в Voice Lab."
      : `Голос «${name}» создан и выбран для озвучивания.`;
    $("#audio-note").textContent = `Выбран личный голос «${name}». Аудио создано ИИ.`;
    showToast(result.requiresVerification ? "Нужна проверка в ElevenLabs" : "Свой голос создан и выбран");
  } catch (error) {
    $("#voice-recording-status").textContent = error.message || "Не удалось создать голос";
    showToast(error.message || "Не удалось создать голос");
    console.error(error);
  } finally {
    button.textContent = "Создать мой голос";
    updateVoiceCloneButton();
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

$("#edit-speech-button").addEventListener("click", () => {
  if (isEditingSpeech) saveSpeechEdits();
  else startSpeechEditing();
});

$("#cancel-speech-edit-button").addEventListener("click", cancelSpeechEditing);

$("#audio-button").addEventListener("click", async () => {
  if (!currentSpeech || !audioCapabilities.enabled || isEditingSpeech) return;
  const button = $("#audio-button");
  const label = button.querySelector(".audio-button-label");
  clearAudio();
  button.disabled = true;
  label.textContent = "Озвучиваем…";
  try {
    const blob = await requestAudio();
    currentAudioUrl = URL.createObjectURL(blob);
    $("#speech-audio").src = currentAudioUrl;
    $("#audio-download").href = currentAudioUrl;
    $("#audio-player").classList.remove("hidden");
    $("#speech-audio").load();
    showToast("Аудио готово — можно репетировать");
  } catch (error) {
    showToast(error.message || "Не удалось создать аудио");
    console.error(error);
  } finally {
    updateAudioButtonState();
    label.textContent = "Озвучить";
  }
});

$("#speech-audio").addEventListener("loadedmetadata", () => {
  const seconds = Math.round($("#speech-audio").duration);
  $("#audio-duration").textContent = Number.isFinite(seconds)
    ? `Фактическая длительность · ${formatTime(seconds)}`
    : "Аудиозапись готова";
});

$("#voice-select").addEventListener("change", () => {
  updateAudioButtonState();
  clearAudio();
});

$("#voice-setup-button").addEventListener("click", () => {
  setVoiceSetupOpen($("#voice-setup-panel").classList.contains("hidden"));
});

$("#record-voice-button").addEventListener("click", () => {
  if (voiceRecorder?.state === "recording") voiceRecorder.stop();
  else startVoiceRecording();
});

$("#voice-name").addEventListener("input", updateVoiceCloneButton);
$("#voice-consent").addEventListener("change", updateVoiceCloneButton);
$("#create-voice-button").addEventListener("click", createVoiceClone);

$("#refresh-voices-button").addEventListener("click", async () => {
  const button = $("#refresh-voices-button");
  button.disabled = true;
  button.textContent = "Обновляем…";
  try {
    const personalCount = await loadVoices();
    if (personalCount > 0) {
      setVoiceSetupOpen(false);
      showToast("Свой голос найден и выбран");
    } else {
      showToast("Личный голос пока не найден");
    }
  } catch (error) {
    showToast(error.message || "Не удалось обновить голоса");
    console.error(error);
  } finally {
    button.disabled = false;
    button.textContent = "Обновить голоса";
  }
});

window.addEventListener("beforeunload", () => {
  if (currentAudioUrl) URL.revokeObjectURL(currentAudioUrl);
  if (voiceSampleUrl) URL.revokeObjectURL(voiceSampleUrl);
  if (voiceRecorder?.state === "recording") voiceRecorder.stop();
  stopVoiceStream();
});

checkMode();
