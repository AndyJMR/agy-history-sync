import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { resolveDataPaths } from "../../src/core/paths.mjs";

export const SCHEMA_SQL = `
CREATE TABLE conversation_summaries (
  conversation_id text PRIMARY KEY,
  title text NOT NULL DEFAULT "",
  preview text NOT NULL DEFAULT "",
  step_count integer NOT NULL DEFAULT 0,
  last_modified_time datetime NOT NULL,
  workspace_uris text NOT NULL,
  status text NOT NULL DEFAULT "",
  source text NOT NULL DEFAULT "",
  project_id text NOT NULL DEFAULT "",
  agent_name text NOT NULL DEFAULT "",
  parent_conversation_id text NOT NULL DEFAULT "",
  nesting_depth integer NOT NULL DEFAULT 0,
  battle_id text NOT NULL DEFAULT "",
  winning_conversation_id text NOT NULL DEFAULT "",
  not_fully_idle numeric NOT NULL DEFAULT false,
  killed numeric NOT NULL DEFAULT false,
  last_user_input_time datetime NOT NULL,
  last_user_input_step_index integer NOT NULL DEFAULT -1,
  app_data_dir text NOT NULL DEFAULT "",
  raw_summary blob,
  group_id text NOT NULL DEFAULT ""
);

CREATE VIRTUAL TABLE conversations_fts USING fts5(
  conversation_id UNINDEXED,
  chunk_index UNINDEXED,
  chunk_first_step UNINDEXED,
  chunk_last_step UNINDEXED,
  last_modified_time UNINDEXED,
  step_count UNINDEXED,
  last_step_created_at UNINDEXED,
  archived UNINDEXED,
  user_step_byte_offsets UNINDEXED,
  agent_step_byte_offsets UNINDEXED,
  title,
  workspace,
  project,
  user_body,
  agent_body,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '1 2 3'
);

CREATE TABLE conversation_parents (
  conversation_id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL
) WITHOUT ROWID;
`;

export function createSandboxEnv(prefix = "agy_test_") {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const geminiDir = path.join(rootDir, ".gemini");
  const paths = resolveDataPaths({ geminiDir });

  fs.mkdirSync(paths.conversationsDir, { recursive: true });
  fs.mkdirSync(paths.brainDir, { recursive: true });
  fs.mkdirSync(paths.annotationsDir, { recursive: true });
  fs.mkdirSync(paths.configDir, { recursive: true });
  fs.mkdirSync(paths.projectsDir, { recursive: true });

  const db = new DatabaseSync(paths.summariesDb);
  db.exec(SCHEMA_SQL);
  db.close();

  // mock sidebar cache
  fs.writeFileSync(paths.protoCachePath, Buffer.from([1, 2, 3, 4]));

  return {
    rootDir,
    paths,
    cleanup() {
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

export function seedConversation(paths, conv) {
  const {
    id,
    title = `Session ${id}`,
    preview = `Preview for ${id}`,
    stepCount = 10,
    lastModified = "2026-12-01T10:00:00Z",
    workspaceUris = '["file:///d%3A/Work/demo"]',
    projectId = "proj-demo",
    parentId = "",
    rawBlob = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]),
    userBody = "hello world",
    agentBody = "hi there",
    convDbContent = `sqlite-content-${id}`,
    transcriptLines = [
      { type: "USER_INPUT", content: userBody, timestamp: lastModified },
      { type: "PLANNER_RESPONSE", content: agentBody, model: "gemini", timestamp: lastModified },
    ],
  } = conv;

  const db = new DatabaseSync(paths.summariesDb);
  try {
    db.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, project_id, parent_conversation_id, last_user_input_time, raw_summary
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, title, preview, stepCount, lastModified, workspaceUris, projectId, parentId, lastModified, rawBlob);

    db.prepare(
      `INSERT INTO conversations_fts (
        conversation_id, chunk_index, chunk_first_step, chunk_last_step, last_modified_time,
        step_count, last_step_created_at, archived, user_step_byte_offsets, agent_step_byte_offsets,
        title, workspace, project, user_body, agent_body
      ) VALUES (?, 0, 0, ?, ?, ?, ?, 0, '', '', ?, ?, ?, ?, ?)`
    ).run(id, stepCount, lastModified, stepCount, lastModified, title, workspaceUris, projectId, userBody, agentBody);

    if (parentId) {
      db.prepare("INSERT OR REPLACE INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)").run(
        id,
        parentId
      );
    }
  } finally {
    db.close();
  }

  fs.writeFileSync(path.join(paths.conversationsDir, `${id}.db`), convDbContent, "utf8");
  const logsDir = path.join(paths.brainDir, id, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    transcriptLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(paths.annotationsDir, `${id}.pbtxt`), `title: "${title}"\n`, "utf8");
}
