import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./public/", import.meta.url));
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || "127.0.0.1";
const defaultModel = "gpt-6.2-sol";
const defaultElevenLabsModel = "eleven_v4";

function parseEnv(source) {
  return Object.fromEntries(source.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!match) return [];
    const value = match[2].replace(/^(['"])(.*)\1$/, "$2");
    return [[match[1], value]];
  }));
}

async function loadLocalEnv() {
  try {
    return parseEnv(await readFile(join(process.cwd(), ".env"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") console.warn(`Не удалось прочитать локальный .env: ${error.message}`);
    return {};
  }
}

async function loadModelConfig(localEnv) {
  const selectedModel = process.env.OPENAI_MODEL || localEnv.OPENAI_MODEL || defaultModel;
  if (process.env.OPENAI_API_KEY) {
    return { apiKey: process.env.OPENAI_API_KEY, model: selectedModel, source: "environment" };
  }
  if (localEnv.OPENAI_API_KEY) {
    return { apiKey: localEnv.OPENAI_API_KEY, model: selectedModel, source: join(process.cwd(), ".env") };
  }

  const candidates = [
    process.env.OPENAI_ENV_FILE,
    localEnv.OPENAI_ENV_FILE
  ].filter(Boolean);

  for (const path of candidates) {
    try {
      const env = parseEnv(await readFile(path, "utf8"));
      if (env.OPENAI_API_KEY) {
        return { apiKey: env.OPENAI_API_KEY, model: selectedModel, source: path };
      }
    } catch (error) {
      if (error.code !== "ENOENT") console.warn(`Не удалось прочитать конфигурацию модели: ${error.message}`);
    }
  }

  return { apiKey: null, model: selectedModel, source: null };
}

const localEnv = await loadLocalEnv();
const { apiKey, model, source: modelConfigSource } = await loadModelConfig(localEnv);
const elevenLabsApiKey = process.env.ELEVENLABS_API_KEY || localEnv.ELEVENLABS_API_KEY || "";
const elevenLabsModel = process.env.ELEVENLABS_MODEL_ID || localEnv.ELEVENLABS_MODEL_ID || defaultElevenLabsModel;
const voiceCloningSetting = process.env.ALLOW_VOICE_CLONING || localEnv.ALLOW_VOICE_CLONING;
const voiceCloningEnabled = voiceCloningSetting
  ? String(voiceCloningSetting).toLowerCase() === "true"
  : ["127.0.0.1", "localhost", "::1"].includes(host);
const allowedOrigins = new Set(
  (process.env.ALLOWED_ORIGINS || localEnv.ALLOWED_ORIGINS || "https://dedotmoroz.github.io")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
);
const rateLimitWindowMs = Number(process.env.RATE_LIMIT_WINDOW_MS || localEnv.RATE_LIMIT_WINDOW_MS || 60_000);
const rateLimitMax = Number(process.env.RATE_LIMIT_MAX || localEnv.RATE_LIMIT_MAX || 10);
const voiceCloneRateLimitMs = Number(
  process.env.VOICE_CLONE_RATE_LIMIT_MS || localEnv.VOICE_CLONE_RATE_LIMIT_MS || 10 * 60_000
);
const maxConcurrentGenerations = Number(
  process.env.MAX_CONCURRENT_GENERATIONS || localEnv.MAX_CONCURRENT_GENERATIONS || 2
);
const requestBuckets = new Map();
const voiceCloneBuckets = new Map();
let activeGenerations = 0;
let activeAudioGenerations = 0;
let activeVoiceClones = 0;
let voiceCache = { expiresAt: 0, voices: [] };

const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8"
};

function json(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const requestHost = req.headers.host;
  const isSameOrigin = requestHost
    && (origin === `http://${requestHost}` || origin === `https://${requestHost}`);
  if (!isSameOrigin && !allowedOrigins.has(origin)) return false;
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type, x-voice-consent");
  res.setHeader("access-control-max-age", "86400");
  res.setHeader("vary", "Origin");
  return true;
}

function clientAddress(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket.remoteAddress || "unknown";
}

function isRateLimited(req) {
  const now = Date.now();
  const key = clientAddress(req);
  const bucket = requestBuckets.get(key);
  if (!bucket || now - bucket.startedAt >= rateLimitWindowMs) {
    requestBuckets.set(key, { startedAt: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > rateLimitMax;
}

function voiceCloneRetryAfter(req) {
  const now = Date.now();
  const key = clientAddress(req);
  const previous = voiceCloneBuckets.get(key);
  if (!previous || now - previous >= voiceCloneRateLimitMs) {
    voiceCloneBuckets.delete(key);
    return 0;
  }
  return voiceCloneRateLimitMs - (now - previous);
}

async function readBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 200_000) throw new Error("Слишком большая заметка");
  }
  return JSON.parse(body || "{}");
}

async function readBinaryBody(req, maxBytes = 12 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Запись больше 12 МБ. Сократите образец и попробуйте снова");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function removeUnsupportedNumericClaims(speech, note) {
  const sourceNumbers = new Set(String(note).match(/\d+(?:[.,]\d+)?%?/g) || []);
  const removed = [];

  speech.sections = speech.sections.map((section) => {
    const sentences = String(section.text || "").match(/[^.!?]+[.!?]?/g) || [];
    const supported = sentences.filter((sentence) => {
      const numbers = sentence.match(/\d+(?:[.,]\d+)?%?/g) || [];
      const hasUnsupported = numbers.some((number) => !sourceNumbers.has(number));
      if (hasUnsupported) removed.push(sentence.trim());
      return !hasUnsupported;
    });
    return { ...section, text: supported.join(" ").trim() };
  });

  if (removed.length) {
    speech.warnings = [
      ...(Array.isArray(speech.warnings) ? speech.warnings : []),
      "Модель предложила неподтверждённую цифру — она удалена. Добавьте проверенные данные, если они есть."
    ];
  }
  return speech;
}

function normalizeSpeech(speech, input) {
  if (!speech || !Array.isArray(speech.sections) || speech.sections.length === 0) {
    throw new Error("Модель вернула пустой сценарий");
  }

  speech = removeUnsupportedNumericClaims(speech, input.note);
  const totalSeconds = Math.max(30, Math.round(Number(input.duration) * 60));
  const wordWeights = speech.sections.map((section) => Math.max(18, String(section.text || "").trim().split(/\s+/).length));
  const weightTotal = wordWeights.reduce((sum, weight) => sum + weight, 0);
  let cursor = 0;

  speech.sections = speech.sections.map((section, index) => {
    const remainingSections = speech.sections.length - index - 1;
    const proposedEnd = index === speech.sections.length - 1
      ? totalSeconds
      : cursor + Math.round((wordWeights[index] / weightTotal) * totalSeconds);
    const end = Math.min(totalSeconds - remainingSections, Math.max(cursor + 1, proposedEnd));
    const normalized = {
      ...section,
      id: section.id || `section-${index + 1}`,
      start: cursor,
      end,
      priority: section.priority === "optional" ? "optional" : "core"
    };
    cursor = end;
    return normalized;
  });

  speech.estimatedSeconds = totalSeconds;
  speech.warnings = Array.isArray(speech.warnings) ? speech.warnings : [];
  return speech;
}

async function generateWithOpenAI(input) {
  const prompt = `Преврати исходную заметку в сценарий, который можно сразу репетировать.

Аудитория: ${input.audience}
Цель: ${input.goal}
Регламент: ${input.duration} мин.
Тон: ${input.tone}

Исходная заметка:
${input.note}

Верни только JSON без markdown по схеме:
{
  "title": "короткое название выступления",
  "thesis": "одна главная мысль",
  "estimatedSeconds": число,
  "warnings": ["чего не хватает в исходнике"],
  "sections": [
    {
      "id": "уникальный-id",
      "start": число секунд,
      "end": число секунд,
      "label": "роль блока: Зацепка, Проблема, Решение, Доказательство, Демо или Финал",
      "text": "естественный текст, который произносит спикер",
      "direction": "короткая ремарка спикеру",
      "keyPhrase": "ключевая фраза из текста, которую стоит произнести дословно",
      "priority": "core или optional"
    }
  ]
}

Требования: уложи разделы в заданный регламент; используй драматургию «напряжение → решение → изменение»; финал должен содержать конкретный следующий шаг. Начни первый блок с короткого естественного приветствия, подходящего выбранной аудитории. После приветствия добавь одно предложение-подводку: обозначь тему выступления или объясни, почему аудитории стоит слушать дальше. Затем плавно перейди к конкретной ситуации и зацепке. Не начинай сразу с проблемы и не используй резкий переход. Всё вступление до главного конфликта должно занимать 10–15 секунд. Не придумывай имя, должность или сведения о спикере, которых нет в исходной заметке. Заверши финальный блок конкретным следующим шагом, после которого добавь одну короткую естественную завершающую реплику, подходящую аудитории и формату разговора. Для публичного или делового выступления можно поблагодарить аудиторию и предложить задать вопросы, если формат предполагает обсуждение. Для личной или неформальной аудитории избегай церемониальных фраз. Не заканчивай речь резко, не повторяй уже сказанный призыв и не используй универсальное «Спасибо за внимание» там, где оно звучит неестественно. Завершающая реплика должна занимать 3–7 секунд. Если в заметке нет доказательства, не создавай блок «Доказательство» — используй «Механика» или «Демо».`;

  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content: "Ты — строгий редактор и режиссёр деловых выступлений. Используй только факты, функции, результаты, числа и примеры, которые буквально присутствуют в исходной заметке. Никогда не придумывай исследования, тесты, метрики, отзывы или возможности продукта. Если для сильного аргумента не хватает подтверждения, добавь это в warnings, но не вставляй выдуманное утверждение в речь."
        },
        { role: "user", content: prompt }
      ],
      response_format: { type: "json_object" },
      reasoning_effort: "medium"
    })
  });

  if (!response.ok) {
    const details = await response.text();
    throw new Error(`Модель вернула ${response.status}: ${details.slice(0, 240)}`);
  }

  const result = await response.json();
  return normalizeSpeech(JSON.parse(result.choices?.[0]?.message?.content || "{}"), input);
}

function speechText(speech) {
  if (!speech || !Array.isArray(speech.sections)) return "";
  return speech.sections
    .map((section) => String(section?.text || "").trim())
    .filter(Boolean)
    .join("\n\n");
}

function voiceStability(tone) {
  if (tone === "Энергично и смело") return 0.3;
  if (tone === "Спокойно и экспертно") return 0.68;
  return 0.48;
}

async function loadElevenLabsVoices(force = false) {
  if (!elevenLabsApiKey) return [];
  if (!force && voiceCache.expiresAt > Date.now()) return voiceCache.voices;

  const response = await fetch("https://api.elevenlabs.io/v2/voices?page_size=100&include_total_count=false", {
    headers: { "xi-api-key": elevenLabsApiKey }
  });
  if (!response.ok) {
    const details = await response.text();
    throw new Error(`ElevenLabs вернул ${response.status}: ${details.slice(0, 240)}`);
  }

  const result = await response.json();
  const voices = (result.voices || []).map((voice) => ({
    id: voice.voice_id,
    name: voice.name,
    category: voice.category || "unknown",
    personal: voice.category !== "premade",
    gender: voice.labels?.gender || "",
    accent: voice.labels?.accent || ""
  }));
  voices.sort((a, b) => Number(b.personal) - Number(a.personal) || a.name.localeCompare(b.name, "ru"));
  voiceCache = { expiresAt: Date.now() + 5 * 60_000, voices };
  return voices;
}

async function generateAudioWithElevenLabs(input) {
  const text = speechText(input.speech);
  const voiceId = String(input.voiceId || "");
  if (!text) throw new Error("В сценарии нет текста для озвучивания");
  if (text.length > 100_000) throw new Error("Сценарий слишком длинный для одной записи. Сократите его и попробуйте снова");
  if (!voiceId) throw new Error("Выберите голос");

  const voices = await loadElevenLabsVoices();
  if (!voices.some((voice) => voice.id === voiceId)) throw new Error("Выбранный голос недоступен этому аккаунту");

  const response = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "xi-api-key": elevenLabsApiKey
      },
      body: JSON.stringify({
        text,
        model_id: elevenLabsModel,
        voice_settings: {
          stability: voiceStability(input.tone),
          similarity_boost: 0.82,
          style: input.tone === "Энергично и смело" ? 0.35 : 0.15,
          use_speaker_boost: true
        }
      })
    }
  );

  if (!response.ok) {
    const details = await response.text();
    throw new Error(`ElevenLabs вернул ${response.status}: ${details.slice(0, 240)}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function voiceSampleExtension(mimeType) {
  if (mimeType.includes("mp4")) return "m4a";
  if (mimeType.includes("mpeg")) return "mp3";
  if (mimeType.includes("wav")) return "wav";
  if (mimeType.includes("ogg")) return "ogg";
  return "webm";
}

async function createElevenLabsVoice({ name, audio, mimeType }) {
  const form = new FormData();
  form.append("name", name);
  form.append("description", "Голос создан в Cicero AI для личной репетиции выступлений");
  form.append("remove_background_noise", "false");
  form.append("files", new Blob([audio], { type: mimeType }), `cicero-voice.${voiceSampleExtension(mimeType)}`);

  const response = await fetch("https://api.elevenlabs.io/v1/voices/add", {
    method: "POST",
    headers: { "xi-api-key": elevenLabsApiKey },
    body: form
  });
  if (!response.ok) {
    const details = await response.text();
    if (response.status === 401 || response.status === 403) {
      throw new Error("ElevenLabs отклонил создание голоса. Проверьте разрешение Voices → Write у API-ключа");
    }
    throw new Error(`ElevenLabs вернул ${response.status}: ${details.slice(0, 300)}`);
  }

  const result = await response.json();
  voiceCache = { expiresAt: 0, voices: [] };
  return {
    voiceId: result.voice_id,
    requiresVerification: Boolean(result.requires_verification)
  };
}

async function serveStatic(req, res) {
  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;
  const requested = pathname === "/" ? "index.html" : pathname.slice(1);
  const safePath = normalize(requested).replace(/^(\.\.(\/|\\|$))+/, "");
  const path = join(root, safePath);

  try {
    const content = await readFile(path);
    res.writeHead(200, {
      "content-type": mime[extname(path)] || "application/octet-stream",
      "cache-control": "no-store"
    });
    res.end(content);
  } catch {
    json(res, 404, { error: "Не найдено" });
  }
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host || "localhost"}`).pathname;

  if (pathname.startsWith("/api/") && !applyCors(req, res)) {
    return json(res, 403, { error: "Источник запроса не разрешён" });
  }

  if (req.method === "OPTIONS" && pathname.startsWith("/api/")) {
    res.writeHead(204);
    return res.end();
  }

  if (req.method === "GET" && pathname === "/api/status") {
    return json(res, 200, {
      mode: apiKey ? "model" : "demo",
      model: apiKey ? model : null,
      audio: {
        enabled: Boolean(elevenLabsApiKey),
        provider: elevenLabsApiKey ? "ElevenLabs" : null,
        model: elevenLabsApiKey ? elevenLabsModel : null,
        voiceCloningEnabled: Boolean(elevenLabsApiKey && voiceCloningEnabled)
      }
    });
  }

  if (req.method === "GET" && pathname === "/api/voices") {
    try {
      if (!elevenLabsApiKey) return json(res, 503, { error: "Для озвучивания нужен ELEVENLABS_API_KEY" });
      const voices = await loadElevenLabsVoices(true);
      return json(res, 200, { voices });
    } catch (error) {
      return json(res, 502, { error: error.message || "Не удалось получить голоса ElevenLabs" });
    }
  }

  if (req.method === "POST" && pathname === "/api/generate") {
    try {
      if (isRateLimited(req)) return json(res, 429, { error: "Слишком много запросов. Попробуйте через минуту" });
      if (activeGenerations >= maxConcurrentGenerations) {
        return json(res, 503, { error: "Сервис занят. Повторите запрос через несколько секунд" });
      }
      const input = await readBody(req);
      if (!input.note?.trim()) return json(res, 400, { error: "Добавьте исходную заметку" });
      if (input.note.length > 12_000) return json(res, 400, { error: "Заметка длиннее 12 000 символов" });
      if (!Number.isFinite(Number(input.duration)) || Number(input.duration) < 0.5 || Number(input.duration) > 30) {
        return json(res, 400, { error: "Регламент должен быть от 30 секунд до 30 минут" });
      }
      if (!apiKey) return json(res, 200, { mode: "demo" });
      activeGenerations += 1;
      try {
        const speech = await generateWithOpenAI(input);
        return json(res, 200, { mode: "model", speech });
      } finally {
        activeGenerations -= 1;
      }
    } catch (error) {
      return json(res, 500, { error: error.message || "Не удалось собрать выступление" });
    }
  }

  if (req.method === "POST" && pathname === "/api/speak") {
    try {
      if (isRateLimited(req)) return json(res, 429, { error: "Слишком много запросов. Попробуйте через минуту" });
      if (!elevenLabsApiKey) return json(res, 503, { error: "Для озвучивания нужен ELEVENLABS_API_KEY" });
      if (activeAudioGenerations >= 1) {
        return json(res, 503, { error: "Озвучивание уже выполняется. Повторите запрос через несколько секунд" });
      }
      const input = await readBody(req);
      activeAudioGenerations += 1;
      try {
        const audio = await generateAudioWithElevenLabs(input);
        res.writeHead(200, {
          "content-type": "audio/mpeg",
          "content-length": audio.length,
          "cache-control": "no-store",
          "content-disposition": "inline; filename=\"cicero-speech.mp3\""
        });
        return res.end(audio);
      } finally {
        activeAudioGenerations -= 1;
      }
    } catch (error) {
      return json(res, 500, { error: error.message || "Не удалось озвучить выступление" });
    }
  }

  if (req.method === "POST" && pathname === "/api/voices/clone") {
    try {
      if (isRateLimited(req)) return json(res, 429, { error: "Слишком много запросов. Попробуйте через минуту" });
      if (!elevenLabsApiKey) return json(res, 503, { error: "Для создания голоса нужен ELEVENLABS_API_KEY" });
      if (!voiceCloningEnabled) return json(res, 403, { error: "Создание голосов отключено на этом сервере" });
      if (req.headers["x-voice-consent"] !== "true") {
        return json(res, 400, { error: "Нужно подтвердить право и согласие на клонирование голоса" });
      }
      if (activeVoiceClones >= 1) {
        return json(res, 503, { error: "Другой голос уже создаётся. Повторите запрос через несколько секунд" });
      }
      const retryAfterMs = voiceCloneRetryAfter(req);
      if (retryAfterMs > 0) {
        const retryAfterMinutes = Math.max(1, Math.ceil(retryAfterMs / 60_000));
        const intervalMinutes = Math.max(1, Math.round(voiceCloneRateLimitMs / 60_000));
        res.setHeader("retry-after", String(Math.ceil(retryAfterMs / 1000)));
        return json(res, 429, { error: `С одного устройства можно создавать один голос раз в ${intervalMinutes} мин. Попробуйте через ${retryAfterMinutes} мин.` });
      }

      const requestUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const name = String(requestUrl.searchParams.get("name") || "").trim();
      if (name.length < 2 || name.length > 50) {
        return json(res, 400, { error: "Название голоса должно содержать от 2 до 50 символов" });
      }
      const mimeType = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      const supportedTypes = new Set(["audio/webm", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav", "audio/ogg"]);
      if (!supportedTypes.has(mimeType)) return json(res, 415, { error: "Формат записи не поддерживается" });

      const audio = await readBinaryBody(req);
      if (audio.length < 1_000) return json(res, 400, { error: "Запись пуста или слишком короткая" });

      const cloneClient = clientAddress(req);
      const reservation = Date.now();
      voiceCloneBuckets.set(cloneClient, reservation);
      activeVoiceClones += 1;
      try {
        const result = await createElevenLabsVoice({ name, audio, mimeType });
        return json(res, 200, result);
      } catch (error) {
        if (voiceCloneBuckets.get(cloneClient) === reservation) voiceCloneBuckets.delete(cloneClient);
        throw error;
      } finally {
        activeVoiceClones -= 1;
      }
    } catch (error) {
      return json(res, 502, { error: error.message || "Не удалось создать голос" });
    }
  }

  if (req.method === "GET") return serveStatic(req, res);
  json(res, 405, { error: "Метод не поддерживается" });
});

server.listen(port, host, () => {
  console.log(`Cicero AI доступен на http://${host}:${port}`);
  console.log(apiKey ? `Режим модели: ${model} (${modelConfigSource === "environment" ? "окружение" : "локальный конфиг"})` : "Демо-режим: OPENAI_API_KEY не задан");
  console.log(elevenLabsApiKey ? `Озвучивание: ElevenLabs (${elevenLabsModel})` : "Озвучивание: ELEVENLABS_API_KEY не задан");
  console.log(voiceCloningEnabled ? "Создание голосов: включено" : "Создание голосов: отключено");
});
