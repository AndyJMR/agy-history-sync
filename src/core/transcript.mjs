import fs from "node:fs";
import path from "node:path";
import { isValidConversationId } from "./paths.mjs";
import { t } from "./i18n.mjs";

const MAX_CONTENT_CHARS = 8000;

function truncateText(text, maxLen = MAX_CONTENT_CHARS) {
  if (typeof text !== "string") return "";
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + t("core.transcriptTruncated", { length: text.length });
}

function normalizeEntry(rawObj, lineIndex) {
  const type = rawObj.type || rawObj.event_type || rawObj.role || "UNKNOWN";
  const timestamp = rawObj.timestamp || rawObj.created_at || rawObj.time || null;

  if (type === "USER_INPUT" || type === "user") {
    return {
      index: lineIndex,
      role: "user",
      type,
      timestamp,
      content: truncateText(
        typeof rawObj.content === "string"
          ? rawObj.content
          : Array.isArray(rawObj.content)
            ? rawObj.content.map((c) => (typeof c === "string" ? c : c.text || "")).join("\n")
            : JSON.stringify(rawObj.content ?? "")
      ),
      mediaCount: Array.isArray(rawObj.media) ? rawObj.media.length : 0,
    };
  }

  if (type === "PLANNER_RESPONSE" || type === "assistant") {
    const toolCalls = Array.isArray(rawObj.tool_calls)
      ? rawObj.tool_calls.map((tc) => ({
          name: tc.name || tc.tool_name || "tool",
          summary: truncateText(
            typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments ?? tc.args ?? ""),
            500
          ),
        }))
      : [];
    return {
      index: lineIndex,
      role: "assistant",
      type,
      timestamp,
      model: rawObj.model || "",
      content: truncateText(typeof rawObj.content === "string" ? rawObj.content : ""),
      thinking: rawObj.thinking ? truncateText(String(rawObj.thinking), 2000) : "",
      toolCalls,
      error: rawObj.error ? truncateText(String(rawObj.error), 1000) : "",
    };
  }

  if (type === "ERROR_MESSAGE" || type === "error") {
    return {
      index: lineIndex,
      role: "error",
      type,
      timestamp,
      content: truncateText(
        typeof rawObj.content === "string"
          ? rawObj.content
          : rawObj.error || rawObj.message || JSON.stringify(rawObj)
      ),
    };
  }

  if (type === "SYSTEM_MESSAGE" || type === "system") {
    return {
      index: lineIndex,
      role: "system",
      type,
      timestamp,
      content: truncateText(typeof rawObj.content === "string" ? rawObj.content : JSON.stringify(rawObj), 1500),
    };
  }

  // GENERIC or tool outputs
  return {
    index: lineIndex,
    role: "tool",
    type,
    timestamp,
    toolName: rawObj.tool_name || rawObj.name || "",
    content: truncateText(
      typeof rawObj.content === "string"
        ? rawObj.content
        : typeof rawObj.output === "string"
          ? rawObj.output
          : JSON.stringify(rawObj),
      1500
    ),
  };
}

/**
 * Read and parse a conversation's transcript.jsonl with pagination and tool-event filtering
 */
export function readConversationTranscript(paths, conversationId, options = {}) {
  if (!isValidConversationId(conversationId)) {
    throw new Error(t("core.invalidConversationId"));
  }
  const { offset = 0, limit = 100, includeTools = true } = options;
  const transcriptPath = path.join(
    paths.brainDir,
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );

  if (!fs.existsSync(transcriptPath)) {
    return {
      exists: false,
      totalMessages: 0,
      offset,
      limit,
      hasMore: false,
      messages: [],
    };
  }

  const rawText = fs.readFileSync(transcriptPath, "utf8");
  const lines = rawText.split(/\r?\n/).filter((l) => l.trim().length > 0);

  const parsed = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const obj = JSON.parse(lines[i]);
      const msg = normalizeEntry(obj, i);
      if (!includeTools && (msg.role === "tool" || msg.role === "system")) {
        continue;
      }
      // Skip completely empty assistant responses
      if (msg.role === "assistant" && !msg.content && !msg.thinking && msg.toolCalls.length === 0 && !msg.error) {
        continue;
      }
      parsed.push(msg);
    } catch {
      // ignore malformed jsonl line
    }
  }

  const slice = parsed.slice(offset, offset + limit);
  return {
    exists: true,
    totalMessages: parsed.length,
    offset,
    limit,
    hasMore: offset + limit < parsed.length,
    messages: slice,
  };
}
