const QUIZ_AI_PROMPT = `You are a quiz-solving assistant. Analyze this screenshot of a multiple choice question. Return ONLY a valid JSON object with no extra text, no markdown, no backticks:
{
  "question": "the question text",
  "options": ["A. option1", "B. option2"],
  "answer": "exact text of correct option as shown in image",
  "reasoning": "brief explanation",
  "confidence": 0.95
}
If multiple correct answers, answer should be an array. Copy the answer text EXACTLY as it appears.`;

const AI_PROVIDERS = {
  openai: {
    label: "OpenAI GPT-4o",
    endpoint: "https://api.openai.com/v1/chat/completions",
    model: "gpt-4o",
    buildPayload(base64Image, prompt) {
      return {
        model: this.model,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              {
                type: "image_url",
                image_url: { url: ensureDataUrl(base64Image) }
              }
            ]
          }
        ],
        temperature: 0
      };
    },
    parseResponse(response) {
      return parseJsonFromText(response?.choices?.[0]?.message?.content || "");
    }
  },
  claude: {
    label: "Anthropic Claude",
    endpoint: "https://api.anthropic.com/v1/messages",
    model: "claude-sonnet-4-20250514",
    buildPayload(base64Image, prompt) {
      return {
        model: this.model,
        max_tokens: 1200,
        temperature: 0,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: stripDataUrl(base64Image)
                }
              },
              { type: "text", text: prompt }
            ]
          }
        ]
      };
    },
    parseResponse(response) {
      const text = (response?.content || [])
        .map((part) => (part?.type === "text" ? part.text : ""))
        .join("");
      return parseJsonFromText(text);
    }
  },
  gemini: {
    label: "Google Gemini",
    endpoint: "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
    model: "gemini-2.5-flash",
    buildPayload(base64Image, prompt) {
      return {
        contents: [
          {
            parts: [
              { text: prompt },
              {
                inline_data: {
                  mime_type: "image/png",
                  data: stripDataUrl(base64Image)
                }
              }
            ]
          }
        ],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 1200
        }
      };
    },
    parseResponse(response) {
      const text = response?.candidates?.[0]?.content?.parts
        ?.map((part) => part.text || "")
        .join("") || "";
      return parseJsonFromText(text);
    }
  },
  qwen: {
    label: "Alibaba Qwen VL",
    endpoint: "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation",
    model: "qwen-vl-plus",
    buildPayload(base64Image, prompt) {
      return {
        model: this.model,
        input: {
          messages: [
            {
              role: "user",
              content: [
                { text: prompt },
                { image: ensureDataUrl(base64Image) }
              ]
            }
          ]
        },
        parameters: {
          result_format: "message",
          temperature: 0
        }
      };
    },
    parseResponse(response) {
      const content = response?.output?.choices?.[0]?.message?.content || [];
      const text = Array.isArray(content)
        ? content.map((part) => part.text || "").join("")
        : String(content || "");
      return parseJsonFromText(text);
    }
  }
};

// The compatible service uses OpenAI-style multimodal requests and responses.
AI_PROVIDERS.qwenCompatible = {
  ...AI_PROVIDERS.openai,
  label: "Qwen VL (兼容接口)",
  endpoint: "https://maas.qianwenaiapi.com/compatible-mode/v1/chat/completions",
  model: "qwen3-vl-plus"
};

// Local OpenAI-compatible servers do not always support response_format.
AI_PROVIDERS.local = {
  ...AI_PROVIDERS.openai,
  label: "本地 AI 模型",
  isLocal: true,
  buildPayload(base64Image, prompt) {
    const payload = AI_PROVIDERS.openai.buildPayload.call(this, base64Image, prompt);
    delete payload.response_format;
    return payload;
  }
};

class AIProviderClient {
  constructor(providers = AI_PROVIDERS) {
    this.providers = providers;
  }

  async query(providerKey, base64Image, apiKey, prompt = QUIZ_AI_PROMPT, options = {}) {
    const resolvedKey = providerKey === "qwen" && options.qwenBackend !== "dashscope"
      ? "qwenCompatible"
      : providerKey;
    let provider = this.providers[resolvedKey];
    if (!provider) {
      throw new Error("未知 AI 服务商");
    }
    if (providerKey === "local") {
      const model = String(options.localModel || "").trim();
      if (!model) {
        throw new Error("请在设置页面填写本地模型名");
      }
      provider = { ...provider, model, endpoint: localChatEndpoint(options.localBaseUrl) };
    }
    if (!apiKey && providerKey !== "local") {
      throw new Error("请在设置页面配置API Key");
    }

    const response = await this.fetchWithRetry(provider, base64Image, apiKey, prompt);
    const parsed = provider.parseResponse(response);
    return normalizeQuizResult(parsed);
  }

  async fetchWithRetry(provider, base64Image, apiKey, prompt) {
    try {
      return await this.fetchOnce(provider, base64Image, apiKey, prompt);
    } catch (error) {
      if (isRateLimitError(error)) {
        throw new Error("请求频繁，请稍后再试");
      }
      await delay(1000);
      return this.fetchOnce(provider, base64Image, apiKey, prompt);
    }
  }

  async fetchOnce(provider, base64Image, apiKey, prompt) {
    const endpoint = provider === this.providers.gemini
      ? `${provider.endpoint.replace("{model}", encodeURIComponent(provider.model))}?key=${encodeURIComponent(apiKey)}`
      : provider.endpoint;
    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: this.buildHeaders(provider, apiKey),
        body: JSON.stringify(provider.buildPayload(base64Image, prompt)),
        ...(provider.isLocal ? { redirect: "error" } : {})
      });
    } catch (error) {
      if (provider.isLocal) {
        throw new Error("无法连接本地模型接口，请检查服务是否启动及接口地址是否正确");
      }
      throw error;
    }

    const text = await response.text();
    const payload = safeJsonParse(text) || { raw: text };
    if (!response.ok) {
      const message = payload?.error?.message || payload?.message || response.statusText || "网络请求失败";
      const detail = provider === this.providers.qwen || provider === this.providers.qwenCompatible
        ? `${provider.label}（${provider.model}）：${message}`
        : message;
      const error = new Error(response.status === 429 ? "请求频繁，请稍后再试" : detail);
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  buildHeaders(provider, apiKey) {
    if (provider.isLocal) {
      return {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      };
    }
    if (provider === this.providers.openai || provider === this.providers.qwenCompatible) {
      return {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      };
    }
    if (provider === this.providers.claude) {
      return {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json"
      };
    }
    if (provider === this.providers.qwen) {
      return {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      };
    }
    return { "Content-Type": "application/json" };
  }
}

function localChatEndpoint(baseUrl) {
  let url;
  try {
    url = new URL(String(baseUrl || "http://127.0.0.1:1234/v1").trim());
  } catch (_error) {
    throw new Error("本地接口地址无效，请填写完整的 HTTP 或 HTTPS 地址");
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("本地接口地址须使用 HTTP 或 HTTPS，且不能包含账号、查询参数或片段");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname.endsWith("/chat/completions")) {
    url.pathname += "/chat/completions";
  }
  return url.toString();
}

function normalizeQuizResult(result) {
  const answer = Array.isArray(result?.answer)
    ? result.answer.map((item) => String(item || "").trim()).filter(Boolean)
    : String(result?.answer || "").trim();
  if ((Array.isArray(answer) && answer.length === 0) || (!Array.isArray(answer) && !answer)) {
    throw new Error("AI 未返回可用答案");
  }
  return {
    question: String(result?.question || "").trim(),
    options: Array.isArray(result?.options) ? result.options.map((item) => String(item)) : [],
    answer,
    reasoning: String(result?.reasoning || "").trim(),
    confidence: clampConfidence(result?.confidence)
  };
}

function clampConfidence(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return 0;
  }
  return Math.max(0, Math.min(1, number));
}

function parseJsonFromText(text) {
  const cleaned = String(text || "")
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();
  const parsed = safeJsonParse(cleaned);
  if (parsed) {
    return parsed;
  }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sliced = cleaned.slice(start, end + 1);
    const slicedParsed = safeJsonParse(sliced);
    if (slicedParsed) {
      return slicedParsed;
    }
  }
  throw new Error("AI 返回格式不是有效 JSON");
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch (_error) {
    return null;
  }
}

function ensureDataUrl(base64Image) {
  const value = String(base64Image || "");
  return value.startsWith("data:image/") ? value : `data:image/png;base64,${value}`;
}

function stripDataUrl(base64Image) {
  return String(base64Image || "").replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitError(error) {
  return error?.status === 429 || String(error?.message || "").includes("请求频繁");
}
