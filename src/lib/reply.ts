import type { ApiMessage, ChatMessage, Stage } from "./types";

/** 스트림 안에 섞여 오는 신호 */
export const REFUSAL_MARK = "[[EUM_REFUSAL]]";
export const ERROR_MARK = "[[EUM_ERROR]]";

/** 모델에 넘기는 최근 메시지 수 (기능설명서: 20개) */
export const CONTEXT_LIMIT = 20;

/** 태그 내용이 끝나는 곳: 닫는 태그 아무거나, 또는 다음 여는 태그 */
const TAG_END = /<\/[^<>]*>|<(?:제목|본문|다른시선|점검)>/;
/** 화면에 새어 나오면 안 되는 태그 (끝에 걸친 반쪽 태그 포함) */
const stripTags = (text: string) => text.replace(/<\/[^<>]*>|<(?:제목|본문|다른시선|점검)>/g, "").replace(/<\/?[^<>]*$/, "").trim();

/**
 * 태그 하나의 내용을 꺼낸다. 아직 닫는 태그가 안 온(스트리밍 중) 경우에도
 * 지금까지 온 만큼 돌려주고, 끝에 걸친 반쪽 태그("</본")는 지운다.
 */
export function extractTag(raw: string, tag: string): string {
  const open = `<${tag}>`;
  const i = raw.indexOf(open);
  if (i === -1) return "";
  const rest = raw.slice(i + open.length);
  // 닫는 태그의 글자가 틀리거나(</本문>) 빠져도, 아무 닫는 태그나 다음 여는 태그에서 끊는다.
  const end = rest.search(TAG_END);
  if (end !== -1) return rest.slice(0, end).trim();
  return rest
    .replace(/<\/?[^>]*$/, "")
    .trim();
}

export interface ParsedReply {
  title: string;
  body: string;
  other: string;
}

/**
 * 모델이 여는 태그를 빼먹었을 때. 첫 줄이 짧으면 제목으로 보고,
 * 끝에 다른시선 태그가 있으면 그 앞 한 줄을 다른시선으로 본다. 아니면 전체가 본문이다.
 */
function parseUntagged(raw: string): ParsedReply {
  let main = raw;
  let other = extractTag(raw, "다른시선");
  if (other) {
    main = raw.slice(0, raw.indexOf("<다른시선>"));
  } else if (/<\/다른시선>\s*$/.test(raw)) {
    const lines = stripTags(raw).split("\n");
    if (lines.length > 2) {
      other = (lines.pop() ?? "").trim();
      main = lines.join("\n");
    }
  }
  const text = stripTags(main);
  const [first, ...rest] = text.split("\n");
  const body = rest.join("\n").trim();
  if (body && first.length <= 40 && !/[.?!]$/.test(first.trim())) {
    return { title: first.trim(), body, other };
  }
  return { title: "", body: text, other };
}

export function parseReply(raw: string): ParsedReply {
  const title = extractTag(raw, "제목");
  const body = extractTag(raw, "본문");
  const other = extractTag(raw, "다른시선");
  if (body || raw.trimStart().startsWith("<본문>")) return { title, body, other };
  if (title) {
    // 본문 여는 태그만 빠졌을 때: 제목 뒤부터 다른시선 앞까지를 본문으로 본다.
    const close = raw.match(/<제목>[^<]*<\/[^<>]*>/);
    if (!close || raw.includes("<본문>")) return { title, body, other };
    const after = raw.slice((close.index ?? 0) + close[0].length).split("<다른시선>")[0];
    return { title, body: stripTags(after), other };
  }
  if (!raw.trim() || raw.trimStart().startsWith("<")) return { title, body, other };
  return parseUntagged(raw);
}

export interface ParsedFlip {
  title: string;
  story: string;
  check: string;
}

export function parseFlip(raw: string): ParsedFlip {
  const title = extractTag(raw, "제목");
  const story = extractTag(raw, "본문");
  const check = extractTag(raw, "점검");
  if (!title && !story && raw.length > 0 && !raw.trimStart().startsWith("<")) {
    return { title: "", story: stripTags(raw), check: "" };
  }
  return { title, story, check };
}

/** 사용자 발화 수 → 단계 (1~2 탐색, 3~5 정리, 6~ 마무리) */
export function stageFor(userTurn: number): Stage {
  if (userTurn <= 2) return "explore";
  if (userTurn <= 5) return "organize";
  return "close";
}

export function countUserTurns(messages: ChatMessage[]): number {
  return messages.filter((m) => m.role === "user").length;
}

/**
 * 화면의 메시지를 모델용 대화로 바꾼다.
 * - 뒤집어보기 결과와 오류 메시지는 뺀다.
 * - 답변은 제목+본문만 넘긴다 (다른 모드 질문은 화면용).
 * - 최근 20개, 첫 메시지는 user, 같은 역할이 이어지면 합친다.
 */
export function toApiMessages(messages: ChatMessage[]): ApiMessage[] {
  const cleaned: ApiMessage[] = [];
  for (const m of messages) {
    if (m.kind === "flip" || m.error) continue;
    let content = m.content;
    if (m.role === "assistant") {
      const p = parseReply(m.content);
      content = [p.title, p.body].filter(Boolean).join("\n");
    }
    content = content.trim();
    if (!content) continue;
    const last = cleaned[cleaned.length - 1];
    if (last && last.role === m.role) {
      last.content += "\n" + content;
    } else {
      cleaned.push({ role: m.role, content });
    }
  }
  let recent = cleaned.slice(-CONTEXT_LIMIT);
  while (recent.length && recent[0].role !== "user") recent = recent.slice(1);
  return recent;
}
