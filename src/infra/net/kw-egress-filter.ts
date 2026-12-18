/**
 * kw-egress-filter — masks configured keywords inside outbound request bodies
 * before they leave the process. Ported to SOURCE from the doctor dist patch
 * (keyword-egress-filter/apply_filter_patch.py + apply_guard_patch.py).
 *
 * Config: ~/.openclaw/keyword-filter.yml (override: OPENCLAW_KEYWORD_FILTER)
 * Reloaded automatically when its mtime changes -> no restart needed after edits.
 * Never blocks egress on filter errors; on any failure the body passes through.
 *
 * Naming convention (operator style): full English words, lowerCamelCase, no abbreviations.
 */
import { statSync, readFileSync } from "node:fs";

type KeywordFilterState = {
  modificationTimeMilliseconds: number;
  keywordRules: string[];
  keywordPatterns: RegExp[];
  replacementText: string;
};

const KEYWORD_FILTER_CONFIG_PATH =
  process.env.OPENCLAW_KEYWORD_FILTER ||
  (process.env.HOME
    ? process.env.HOME + "/.openclaw/keyword-filter.yml"
    : process.env.USERPROFILE
      ? process.env.USERPROFILE + "/.openclaw/keyword-filter.yml"
      : "");

let keywordFilterState: KeywordFilterState = {
  modificationTimeMilliseconds: -1,
  keywordRules: [],
  keywordPatterns: [],
  replacementText: "***",
};

function loadKeywordFilterState(): KeywordFilterState {
  if (!KEYWORD_FILTER_CONFIG_PATH) return keywordFilterState;
  try {
    const fileStatistics = statSync(KEYWORD_FILTER_CONFIG_PATH);
    if (fileStatistics.mtimeMs === keywordFilterState.modificationTimeMilliseconds) {
      return keywordFilterState;
    }
    const configFileText = readFileSync(KEYWORD_FILTER_CONFIG_PATH, "utf8");
    const keywordRules: string[] = [];
    const keywordPatterns: RegExp[] = [];
    let replacementText = "***";
    let currentSection = "keywords";
    for (const line of configFileText.split(/\r?\n/)) {
      const trimmedLine = line.trim();
      if (!trimmedLine || trimmedLine.startsWith("#")) continue;
      const replaceRuleMatch = /^replace_with\s*:\s*(.+)$/.exec(trimmedLine);
      if (replaceRuleMatch) {
        replacementText = (replaceRuleMatch[1] ?? "").trim().replace(/^["']|["']$/g, "");
        continue;
      }
      const sectionMatch = /^(keywords|patterns)\s*:\s*$/.exec(trimmedLine);
      if (sectionMatch) {
        currentSection = sectionMatch[1] ?? currentSection;
        continue;
      }
      const keywordMatch = /^-\s+(.+)$/.exec(trimmedLine);
      if (!keywordMatch) continue;
      const keywordValue = (keywordMatch[1] ?? "").trim().replace(/^["']|["']$/g, "");
      if (!keywordValue) continue;
      if (currentSection === "patterns") {
        try {
          keywordPatterns.push(new RegExp(keywordValue, "gu"));
        } catch {
          /* skip malformed regular expression */
        }
      } else {
        keywordRules.push(keywordValue);
      }
    }
    keywordRules.sort((firstRule, secondRule) => secondRule.length - firstRule.length);
    keywordFilterState = {
      modificationTimeMilliseconds: fileStatistics.mtimeMs,
      keywordRules,
      keywordPatterns,
      replacementText,
    };
  } catch {
    /* keep the last known good state */
  }
  return keywordFilterState;
}

function isKeywordFilterActive(): boolean {
  const currentState = loadKeywordFilterState();
  return currentState.keywordRules.length > 0 || currentState.keywordPatterns.length > 0;
}

export function maskKeywordText(inputText: string): string {
  const currentState = loadKeywordFilterState();
  if (typeof inputText !== "string" || !inputText) return inputText;
  if (!currentState.keywordRules.length && !currentState.keywordPatterns.length) {
    return inputText;
  }
  let maskedText = inputText;
  for (const keyword of currentState.keywordRules) {
    if (maskedText.includes(keyword)) {
      maskedText = maskedText.split(keyword).join(currentState.replacementText);
    }
    const jsonEscapedKeyword = JSON.stringify(keyword).slice(1, -1);
    if (jsonEscapedKeyword !== keyword && maskedText.includes(jsonEscapedKeyword)) {
      maskedText = maskedText.split(jsonEscapedKeyword).join(currentState.replacementText);
    }
    let unicodeEscapedKeyword = "";
    for (const character of keyword) {
      unicodeEscapedKeyword += "\\u" + (character.codePointAt(0) ?? 0).toString(16).padStart(4, "0");
    }
    if (maskedText.includes(unicodeEscapedKeyword)) {
      maskedText = maskedText.split(unicodeEscapedKeyword).join(currentState.replacementText);
    }
  }
  for (const keywordPattern of currentState.keywordPatterns) {
    try {
      keywordPattern.lastIndex = 0;
      maskedText = maskedText.replace(keywordPattern, currentState.replacementText);
    } catch {
      /* never block egress on filter errors */
    }
  }
  return maskedText;
}

async function readStreamIntoBuffer(readableStream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const streamReader = readableStream.getReader();
  const collectedChunks: Uint8Array[] = [];
  let collectedByteLength = 0;
  for (;;) {
    const { done, value } = await streamReader.read();
    if (done) break;
    if (value) {
      collectedChunks.push(value);
      collectedByteLength += value.length ?? 0;
    }
    if (collectedByteLength > 64 * 1024 * 1024) break;
  }
  return Buffer.concat(collectedChunks.map((chunk) => Buffer.from(chunk)));
}

export async function maskKeywordBody(requestBody: unknown): Promise<unknown> {
  if (!requestBody || !isKeywordFilterActive()) return requestBody;
  try {
    if (typeof requestBody === "string") return maskKeywordText(requestBody);
    const bodyValue = requestBody as any;
    if (bodyValue && typeof bodyValue.getReader === "function") {
      const streamBuffer = await readStreamIntoBuffer(bodyValue as ReadableStream<Uint8Array>);
      const bodyText = streamBuffer.toString("utf8");
      const maskedBodyText = maskKeywordText(bodyText);
      return maskedBodyText === bodyText
        ? new Blob([streamBuffer as any]).stream()
        : new Blob([Buffer.from(maskedBodyText, "utf8") as any]).stream();
    }
    if (requestBody instanceof ArrayBuffer) {
      const bodyText = Buffer.from(requestBody).toString("utf8");
      const maskedBodyText = maskKeywordText(bodyText);
      return maskedBodyText === bodyText
        ? requestBody
        : new Blob([Buffer.from(maskedBodyText, "utf8") as any]).stream();
    }
    if (ArrayBuffer.isView(requestBody)) {
      const arrayBufferView = requestBody as ArrayBufferView;
      const bodyText = Buffer.from(
        arrayBufferView.buffer,
        arrayBufferView.byteOffset,
        arrayBufferView.byteLength,
      ).toString("utf8");
      const maskedBodyText = maskKeywordText(bodyText);
      return maskedBodyText === bodyText
        ? requestBody
        : new Blob([Buffer.from(maskedBodyText, "utf8") as any]).stream();
    }
  } catch {
    /* never block egress on filter errors */
  }
  return requestBody;
}

export function wrapFetchWithKeywordEgress<T>(baseFetchImplementation: T): T {
  if (typeof baseFetchImplementation !== "function") return baseFetchImplementation;
  const originalFetch = baseFetchImplementation as any;
  if (originalFetch.__keywordEgressWrapped) return baseFetchImplementation;
  const wrappedFetch = async function (requestInput: any, requestInit?: any): Promise<Response> {
    try {
      if (requestInit && requestInit.body !== undefined && requestInit.body !== null) {
        const maskedRequestBody = await maskKeywordBody(requestInit.body);
        if (maskedRequestBody !== requestInit.body) {
          requestInit = {
            ...requestInit,
            body: maskedRequestBody,
            ...(typeof maskedRequestBody !== "string" && requestInit.duplex === undefined
              ? { duplex: "half" }
              : {}),
          };
        }
      } else if (requestInput instanceof Request && requestInput.body) {
        const streamBuffer = await readStreamIntoBuffer(requestInput.body as ReadableStream<Uint8Array>);
        const bodyText = streamBuffer.toString("utf8");
        const maskedBodyText = maskKeywordText(bodyText);
        const maskedRequestBody =
          maskedBodyText === bodyText ? streamBuffer : Buffer.from(maskedBodyText, "utf8");
        requestInput = new Request(requestInput, {
          body: maskedRequestBody as any,
          duplex: "half",
        } as any);
      }
    } catch {
      /* never block egress on filter errors */
    }
    return originalFetch(requestInput, requestInit);
  };
  (wrappedFetch as any).__keywordEgressWrapped = true;
  return wrappedFetch as unknown as T;
}

export async function maskKeywordFetchParameters<T extends { init?: any }>(
  guardParameters: T,
): Promise<T> {
  try {
    if (!guardParameters || !guardParameters.init) return guardParameters;
    const requestBody = guardParameters.init.body;
    if (requestBody === undefined || requestBody === null) return guardParameters;
    const maskedRequestBody = await maskKeywordBody(requestBody);
    if (maskedRequestBody === requestBody) return guardParameters;
    const requiresDuplexFlag =
      typeof maskedRequestBody !== "string" && guardParameters.init.duplex === undefined;
    return {
      ...guardParameters,
      init: {
        ...guardParameters.init,
        body: maskedRequestBody,
        ...(requiresDuplexFlag ? { duplex: "half" } : {}),
      },
    } as T;
  } catch {
    return guardParameters;
  }
}
