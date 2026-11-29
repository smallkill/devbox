// 回答模型:全部走 Cloudflare Workers AI(免費額度內),不再呼叫任何外部 LLM API。
// 主:Gemma 4 26B A4B(MoE,便宜、多語);備援:Llama 3.3 70B(歷來線上主力)。
// 檢索(bge-m3 / Vectorize)不在這裡。

export const PRIMARY_MODEL = "@cf/google/gemma-4-26b-a4b-it";
export const FALLBACK_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const ANSWER_MODELS = [PRIMARY_MODEL, FALLBACK_MODEL] as const;
export type AnswerModel = (typeof ANSWER_MODELS)[number];

export const ANSWER_MAX_TOKENS = 600;     // 實測最長回答約 370 tokens;硬上限控 neuron 用量
// 等到第一段內容的上限(依模型順序),逾時換下一個;備援給短一點,最壞 ~20s 就回 503。
export const FIRST_TOKEN_TIMEOUTS_MS: readonly number[] = [12_000, 8_000];
export const ANSWER_TOTAL_MS = 30_000;    // 整段串流總時限:中途卡住時保留已輸出內容並收尾

export interface ChatMsg { role: "system" | "user" | "assistant"; content: string }

/** 各模型的 AI.run 輸入。Gemma 4 預設會先輸出 reasoning,關掉省 neuron 與延遲。 */
export function buildRunInput(model: AnswerModel, messages: ChatMsg[]): Record<string, unknown> {
  if (model === PRIMARY_MODEL) {
    return {
      messages,
      stream: true,
      max_completion_tokens: ANSWER_MAX_TOKENS,
      chat_template_kwargs: { enable_thinking: false },
    };
  }
  return { messages, stream: true, max_tokens: ANSWER_MAX_TOKENS };
}

const enc = new TextEncoder();
const sse = (obj: unknown) => enc.encode("data: " + JSON.stringify(obj) + "\n\n");
const doneFrame = () => enc.encode("data: [DONE]\n\n"); // 每次新建:buffer 被消費後會 detach,不能共用

/**
 * Workers AI SSE → 前端既有格式 `data: {"response":"<token>"}` 的增量解析器。
 * 新模型(Gemma 4 等)送 OpenAI 風格 `choices[0].delta.content`;舊模型(Llama)送 `response`。
 * 兩種都收;`reasoning_content` 一律丟棄(不讓思考過程外洩到答案)。
 * 純數字 token 偶以 JSON number 出現 → 轉字串。
 */
function createParser() {
  const dec = new TextDecoder();
  let buf = "";
  const pick = (v: unknown): string =>
    typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
  const handle = (line: string, out: Uint8Array[]) => {
    const t = line.trim();
    if (!t.startsWith("data:")) return;
    const payload = t.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let ev: { response?: unknown; choices?: { delta?: { content?: unknown } }[] };
    try { ev = JSON.parse(payload); } catch { return; }
    const text = pick(ev.choices?.[0]?.delta?.content) || pick(ev.response);
    if (text) out.push(sse({ response: text }));
  };
  return {
    push(chunk: Uint8Array): Uint8Array[] {
      const out: Uint8Array[] = [];
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) handle(l, out);
      return out;
    },
    end(): Uint8Array[] {
      const out: Uint8Array[] = [];
      if (buf) handle(buf, out);
      buf = "";
      return out;
    },
  };
}

/**
 * 先「讀到第一段實際內容」才算成功:串流在出任何文字前就結束/出錯 → throw,
 * 呼叫端可換備援模型(此時回應標頭尚未送出)。之後轉成 `data: {"response":...}` ... `data: [DONE]`;
 * 中途出錯或超過總時限(totalMs,從開始讀算起)則保留已輸出內容並正常收尾。
 */
export async function normalizeAnswerStream(
  body: ReadableStream<Uint8Array>,
  totalMs = ANSWER_TOTAL_MS,
): Promise<ReadableStream<Uint8Array>> {
  const deadline = Date.now() + totalMs;
  const reader = body.getReader();
  const parser = createParser();
  let first: Uint8Array[] = [];
  let finished = false;
  try {
    while (first.length === 0) {
      const { value, done } = await reader.read();
      if (done) { first = parser.end(); finished = true; break; }
      first = parser.push(value);
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    throw e;
  }
  if (first.length === 0) {
    reader.cancel().catch(() => {});
    throw new Error("answer_empty");
  }
  return new ReadableStream<Uint8Array>({
    start(ctl) {
      for (const f of first) ctl.enqueue(f);
      if (finished) { ctl.enqueue(doneFrame()); ctl.close(); }
    },
    async pull(ctl) {
      // 一次 pull 必須至少 enqueue 一筆或 close,否則串流會卡住(半截 SSE 行不產生 frame)。
      try {
        for (;;) {
          const left = deadline - Date.now();
          let timer: ReturnType<typeof setTimeout> | null = null;
          const expired = new Promise<"expired">((res) => {
            timer = setTimeout(() => res("expired"), Math.max(0, left));
          });
          const r = await Promise.race([reader.read(), expired]);
          if (timer !== null) clearTimeout(timer);
          if (r === "expired") throw new Error("total_timeout");
          const { value, done } = r;
          if (done) {
            for (const f of parser.end()) ctl.enqueue(f);
            ctl.enqueue(doneFrame());
            ctl.close();
            return;
          }
          const frames = parser.push(value);
          if (frames.length > 0) {
            for (const f of frames) ctl.enqueue(f);
            return;
          }
        }
      } catch {
        reader.cancel().catch(() => {}); // 停掉上游,免得繼續燒 neuron / 卡住 log 分支
        ctl.enqueue(doneFrame());
        ctl.close();
      }
    },
    cancel() {
      return reader.cancel().catch(() => {});
    },
  });
}

/** AI binding 的最小介面(方便測試注入)。 */
export interface AiRunner {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

/**
 * 依序嘗試主模型 → 備援模型;每個模型「呼叫 + 讀到第一段內容」須在時限內完成,
 * 否則(錯誤 / 逾時 / 空串流)換下一個。全部失敗 → throw(呼叫端回 503)。
 * 回傳實際產生答案的模型 ID,供 ask_log / x-model 記錄。
 */
export async function openAnswer(
  ai: AiRunner,
  messages: ChatMsg[],
  models: readonly AnswerModel[] = ANSWER_MODELS,
  timeoutsMs: readonly number[] = FIRST_TOKEN_TIMEOUTS_MS,
): Promise<{ stream: ReadableStream<Uint8Array>; model: AnswerModel }> {
  let lastErr: unknown = new Error("no_model");
  for (const [i, model] of models.entries()) {
    const timeoutMs = timeoutsMs[Math.min(i, timeoutsMs.length - 1)];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const attempt = (async () => {
      const body = (await ai.run(model, buildRunInput(model, messages))) as ReadableStream<Uint8Array>;
      if (!body || typeof (body as ReadableStream).getReader !== "function") throw new Error("not_stream");
      return normalizeAnswerStream(body);
    })();
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error("timeout")), timeoutMs);
    });
    try {
      const stream = await Promise.race([attempt, timeout]);
      return { stream, model };
    } catch (e) {
      lastErr = e;
      // 逾時後若底層稍後才成功,把它取消掉,免得白燒 neuron。
      attempt.then((s) => s.cancel().catch(() => {}), () => {});
      console.warn("answer_fallback", model, e instanceof Error ? e.message : "error");
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
  throw lastErr;
}
