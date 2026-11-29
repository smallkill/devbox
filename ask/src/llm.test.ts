import { describe, it, expect } from "vitest";
import {
  normalizeAnswerStream,
  openAnswer,
  buildRunInput,
  PRIMARY_MODEL,
  FALLBACK_MODEL,
  ANSWER_MAX_TOKENS,
  type AiRunner,
} from "./llm";
import { parseSSEAnswer } from "./rag";

const ev = (o: unknown) => "data: " + JSON.stringify(o) + "\n\n";
const oai = (content: unknown, reasoning?: string) =>
  ev({ choices: [{ index: 0, delta: { content, ...(reasoning ? { reasoning_content: reasoning } : {}) } }] });
const enc = new TextEncoder();
function src(chunks: string[], errAfter = false): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]));
      else if (errAfter) return new Promise<void>((r) => setTimeout(() => { c.error(new Error("boom")); r(); }, 20));
      else c.close();
    },
  });
}
async function run(chunks: string[], errAfter = false): Promise<string> {
  const s = await normalizeAnswerStream(src(chunks, errAfter));
  return new Response(s).text();
}

describe("normalizeAnswerStream", () => {
  it("converts OpenAI-style deltas (split across chunks) into response frames + DONE", async () => {
    const a = oai("你好");
    const b = oai("世界");
    const out = await run([oai(""), a.slice(0, 20), a.slice(20) + b.slice(0, 10), b.slice(10), "data: [DONE]\n\n"]);
    expect(parseSSEAnswer(out)).toBe("你好世界");
    expect(out.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });
  it("accepts legacy {response} frames, including numeric tokens", async () => {
    const out = await run([ev({ response: "西元" }), ev({ response: 2023 }), ev({ response: "年" })]);
    expect(parseSSEAnswer(out)).toBe("西元2023年");
  });
  it("drops reasoning_content", async () => {
    const out = await run([oai(null, "thinking..."), oai("答案")]);
    expect(parseSSEAnswer(out)).toBe("答案");
    expect(out).not.toContain("thinking");
  });
  it("throws (so caller can fall back) when stream has no content", async () => {
    await expect(run(["data: not-json\n\n", oai(""), ev({ response: "" }), "data: [DONE]\n\n"])).rejects.toThrow("answer_empty");
  });
  it("throws when source errors before any text", async () => {
    await expect(run([], true)).rejects.toThrow("boom");
  });
  it("keeps already-streamed text and ends cleanly if the source errors mid-stream", async () => {
    const out = await run([oai("部分")], true);
    expect(parseSSEAnswer(out)).toBe("部分");
    expect(out.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });
});

describe("normalizeAnswerStream total deadline", () => {
  it("keeps streamed text and closes with DONE when upstream stalls past the deadline", async () => {
    let i = 0;
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      pull(c) {
        if (i++ === 0) { c.enqueue(enc.encode(oai("前半"))); return; }
        return new Promise<void>(() => {}); // 永不再出資料
      },
      cancel() { cancelled = true; },
    });
    const out = await new Response(await normalizeAnswerStream(stalled, 50)).text();
    expect(parseSSEAnswer(out)).toBe("前半");
    expect(out.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(cancelled).toBe(true);
  });
});

describe("buildRunInput", () => {
  const msgs = [{ role: "user" as const, content: "q" }];
  it("primary: streaming, capped, thinking disabled", () => {
    const i = buildRunInput(PRIMARY_MODEL, msgs);
    expect(i.stream).toBe(true);
    expect(i.max_completion_tokens).toBe(ANSWER_MAX_TOKENS);
    expect(i.chat_template_kwargs).toEqual({ enable_thinking: false });
  });
  it("fallback: streaming, capped", () => {
    const i = buildRunInput(FALLBACK_MODEL, msgs);
    expect(i.stream).toBe(true);
    expect(i.max_tokens).toBe(ANSWER_MAX_TOKENS);
  });
});

describe("openAnswer", () => {
  const msgs = [{ role: "user" as const, content: "q" }];
  it("uses primary model when it works", async () => {
    const calls: string[] = [];
    const ai: AiRunner = { run: async (m) => { calls.push(m); return src([oai("hi")]); } };
    const r = await openAnswer(ai, msgs);
    expect(r.model).toBe(PRIMARY_MODEL);
    expect(calls).toEqual([PRIMARY_MODEL]);
    expect(parseSSEAnswer(await new Response(r.stream).text())).toBe("hi");
  });
  it("falls back when primary throws", async () => {
    const ai: AiRunner = {
      run: async (m) => {
        if (m === PRIMARY_MODEL) throw new Error("4006");
        return src([ev({ response: "fb" })]);
      },
    };
    const r = await openAnswer(ai, msgs);
    expect(r.model).toBe(FALLBACK_MODEL);
    expect(parseSSEAnswer(await new Response(r.stream).text())).toBe("fb");
  });
  it("falls back when primary returns an empty stream", async () => {
    const ai: AiRunner = {
      run: async (m) => (m === PRIMARY_MODEL ? src(["data: [DONE]\n\n"]) : src([ev({ response: "fb" })])),
    };
    expect((await openAnswer(ai, msgs)).model).toBe(FALLBACK_MODEL);
  });
  it("falls back when primary times out", async () => {
    const ai: AiRunner = {
      run: async (m) => (m === PRIMARY_MODEL ? new Promise(() => {}) : src([ev({ response: "fb" })])),
    };
    expect((await openAnswer(ai, msgs, undefined, [30, 30])).model).toBe(FALLBACK_MODEL);
  });
  it("throws when every model fails", async () => {
    const ai: AiRunner = { run: async () => { throw new Error("down"); } };
    await expect(openAnswer(ai, msgs)).rejects.toThrow("down");
  });
});
