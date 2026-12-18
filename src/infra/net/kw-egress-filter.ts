/**
 * kw-egress-filter — masks configured keywords inside outbound request bodies
 * before they leave the process. Ported to SOURCE from the doctor dist patch
 * (keyword-egress-filter/apply_filter_patch.py + apply_guard_patch.py).
 *
 * Config: ~/.openclaw/keyword-filter.yml (override: OPENCLAW_KEYWORD_FILTER)
 * Reloaded automatically when its mtime changes -> no restart needed after edits.
 * Never blocks egress on filter errors; on any failure the body passes through.
 */
import { statSync, readFileSync } from "node:fs";

type KwState = { mtime: number; rules: string[]; patterns: RegExp[]; repl: string };

const KW_CFG =
  process.env.OPENCLAW_KEYWORD_FILTER ||
  (process.env.HOME
    ? process.env.HOME + "/.openclaw/keyword-filter.yml"
    : process.env.USERPROFILE
      ? process.env.USERPROFILE + "/.openclaw/keyword-filter.yml"
      : "");

let kwState: KwState = { mtime: -1, rules: [], patterns: [], repl: "***" };

function kwLoad(): KwState {
  if (!KW_CFG) return kwState;
  try {
    const st = statSync(KW_CFG);
    if (st.mtimeMs === kwState.mtime) return kwState;
    const text = readFileSync(KW_CFG, "utf8");
    const rules: string[] = [];
    const patterns: RegExp[] = [];
    let repl = "***";
    let section = "keywords";
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const rm = /^replace_with\s*:\s*(.+)$/.exec(t);
      if (rm) {
        repl = (rm[1] ?? "").trim().replace(/^["']|["']$/g, "");
        continue;
      }
      const sm = /^(keywords|patterns)\s*:\s*$/.exec(t);
      if (sm) {
        section = sm[1] ?? section;
        continue;
      }
      const km = /^-\s+(.+)$/.exec(t);
      if (!km) continue;
      const v = (km[1] ?? "").trim().replace(/^["']|["']$/g, "");
      if (!v) continue;
      if (section === "patterns") {
        try {
          patterns.push(new RegExp(v, "gu"));
        } catch {
          /* skip bad regex */
        }
      } else {
        rules.push(v);
      }
    }
    rules.sort((a, b) => b.length - a.length);
    kwState = { mtime: st.mtimeMs, rules, patterns, repl };
  } catch {
    /* keep last good state */
  }
  return kwState;
}

function kwActive(): boolean {
  const st = kwLoad();
  return st.rules.length > 0 || st.patterns.length > 0;
}

export function kwMaskText(text: string): string {
  const st = kwLoad();
  if (typeof text !== "string" || !text) return text;
  if (!st.rules.length && !st.patterns.length) return text;
  let out = text;
  for (const k of st.rules) {
    if (out.includes(k)) out = out.split(k).join(st.repl);
    const jsonEsc = JSON.stringify(k).slice(1, -1);
    if (jsonEsc !== k && out.includes(jsonEsc)) out = out.split(jsonEsc).join(st.repl);
    let uni = "";
    for (const ch of k) uni += "\\u" + (ch.codePointAt(0) ?? 0).toString(16).padStart(4, "0");
    if (out.includes(uni)) out = out.split(uni).join(st.repl);
  }
  for (const re of st.patterns) {
    try {
      re.lastIndex = 0;
      out = out.replace(re, st.repl);
    } catch {
      /* never block egress on filter errors */
    }
  }
  return out;
}

async function kwReadStream(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length ?? 0;
    }
    if (total > 64 * 1024 * 1024) break;
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

export async function kwMaskBody(body: unknown): Promise<unknown> {
  if (!body || !kwActive()) return body;
  try {
    if (typeof body === "string") return kwMaskText(body);
    const anyBody = body as any;
    if (anyBody && typeof anyBody.getReader === "function") {
      const buf = await kwReadStream(anyBody as ReadableStream<Uint8Array>);
      const text = buf.toString("utf8");
      const masked = kwMaskText(text);
      return masked === text
        ? new Blob([buf as any]).stream()
        : new Blob([Buffer.from(masked, "utf8") as any]).stream();
    }
    if (body instanceof ArrayBuffer) {
      const text = Buffer.from(body).toString("utf8");
      const masked = kwMaskText(text);
      return masked === text ? body : new Blob([Buffer.from(masked, "utf8") as any]).stream();
    }
    if (ArrayBuffer.isView(body)) {
      const view = body as ArrayBufferView;
      const text = Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("utf8");
      const masked = kwMaskText(text);
      return masked === text ? body : new Blob([Buffer.from(masked, "utf8") as any]).stream();
    }
  } catch {
    /* never block egress on filter errors */
  }
  return body;
}

export function wrapFetchWithKeywordEgress<T>(base: T): T {
  if (typeof base !== "function") return base;
  const anyBase = base as any;
  if (anyBase.__kwWrapped) return base;
  const wrapped = async function (input: any, init?: any): Promise<Response> {
    try {
      if (init && init.body !== undefined && init.body !== null) {
        const masked = await kwMaskBody(init.body);
        if (masked !== init.body) {
          init = {
            ...init,
            body: masked,
            ...(typeof masked !== "string" && init.duplex === undefined ? { duplex: "half" } : {}),
          };
        }
      } else if (input instanceof Request && input.body) {
        const buf = await kwReadStream(input.body as ReadableStream<Uint8Array>);
        const text = buf.toString("utf8");
        const masked = kwMaskText(text);
        const body = masked === text ? buf : Buffer.from(masked, "utf8");
        input = new Request(input, { body: body as any, duplex: "half" } as any);
      }
    } catch {
      /* never block egress on filter errors */
    }
    return anyBase(input, init);
  };
  (wrapped as any).__kwWrapped = true;
  return wrapped as unknown as T;
}

export async function kwMaskFetchParams<T extends { init?: any }>(params: T): Promise<T> {
  try {
    if (!params || !params.init) return params;
    const body = params.init.body;
    if (body === undefined || body === null) return params;
    const masked = await kwMaskBody(body);
    if (masked === body) return params;
    const needsDuplex = typeof masked !== "string" && params.init.duplex === undefined;
    return {
      ...params,
      init: { ...params.init, body: masked, ...(needsDuplex ? { duplex: "half" } : {}) },
    } as T;
  } catch {
    return params;
  }
}
