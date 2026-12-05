import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./public/", import.meta.url));
const port = Number(process.env.PORT || 4173);
const defaultModel = "gpt-6.2-sol";

function parseEnv(source) {
  return Object.fromEntries(source.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!match) return [];
    const value = match[2].replace(/^(['"])(.*)\1$/, "$2");
    return [[match[1], value]];
  }));
}

async function loadModelConfig() {
  let localEnv = {};
  try {
    localEnv = parseEnv(await readFile(join(process.cwd(), ".env"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") console.warn(`Не удалось прочитать локальный .env: ${error.message}`);
  }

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

const { apiKey, model, source: modelConfigSource } = await loadModelConfig();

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

async function readBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 200_000) throw new Error("Слишком большая заметка");
  }
  return JSON.parse(body || "{}");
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

Требования: уложи разделы в заданный регламент; используй драматургию «напряжение → решение → изменение»; финал должен содержать конкретный следующий шаг. Если в заметке нет доказательства, не создавай блок «Доказательство» — используй «Механика» или «Демо».`;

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
  if (req.method === "GET" && req.url === "/api/status") {
    return json(res, 200, { mode: apiKey ? "model" : "demo", model: apiKey ? model : null });
  }

  if (req.method === "POST" && req.url === "/api/generate") {
    try {
      const input = await readBody(req);
      if (!input.note?.trim()) return json(res, 400, { error: "Добавьте исходную заметку" });
      if (!apiKey) return json(res, 200, { mode: "demo" });
      const speech = await generateWithOpenAI(input);
      return json(res, 200, { mode: "model", speech });
    } catch (error) {
      return json(res, 500, { error: error.message || "Не удалось собрать выступление" });
    }
  }

  if (req.method === "GET") return serveStatic(req, res);
  json(res, 405, { error: "Метод не поддерживается" });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Речь доступна на http://localhost:${port}`);
  console.log(apiKey ? `Режим модели: ${model} (${modelConfigSource === "environment" ? "окружение" : "локальный конфиг"})` : "Демо-режим: OPENAI_API_KEY не задан");
});
