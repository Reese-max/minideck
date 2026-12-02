import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { appendProjectMessage, deleteProjectData, saveDeckVersion } from "../src/store.js";

const saveActions = [];
const failingD1 = {
  prepare(sql) {
    if (sql.startsWith("SELECT id")) {
      return {
        bind() {
          return this;
        },
        async first() {
          return { current_version: 0 };
        },
      };
    }
    return { bind() { return this; } };
  },
  async batch() {
    throw new Error("D1 batch failed");
  },
};
const saveBucket = {
  async put(key) {
    saveActions.push(["put", key]);
  },
  async delete(key) {
    saveActions.push(["delete", key]);
  },
};

await assert.rejects(
  saveDeckVersion(failingD1, saveBucket, "project", "<html />", "test"),
  /D1 batch failed/,
);
assert.deepEqual(saveActions, [
  ["put", "decks/project/1.html"],
  ["delete", "decks/project/1.html"],
]);

let deleteBatchCalled = false;
const deleteD1 = {
  prepare(sql) {
    if (sql.startsWith("SELECT id")) {
      return {
        bind() {
          return this;
        },
        async first() {
          return { id: "project", current_version: 1 };
        },
      };
    }
    if (sql.startsWith("SELECT r2_key")) {
      return {
        bind() {
          return this;
        },
        async all() {
          return { results: [{ r2_key: "decks/project/1.html" }] };
        },
      };
    }
    return { bind() { return this; } };
  },
  async batch() {
    deleteBatchCalled = true;
  },
};
const unavailableR2 = {
  async delete() {
    throw new Error("R2 unavailable");
  },
};

const pending = await deleteProjectData(deleteD1, unavailableR2, "project");
assert.deepEqual(pending, { cleanupPending: 1 });
assert.equal(deleteBatchCalled, false);
console.log("PASS D1 失敗時回收 R2；R2 失敗時保留 D1 metadata");

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
sqlite.exec("INSERT INTO projects(id, current_version, status) VALUES ('revision', 1, 'generating')");
const concurrentD1 = {
  prepare(sql) {
    const statement = sqlite.prepare(sql);
    return {
      bind(...values) {
        return {
          first: () => statement.get(...values),
          run: () => statement.run(...values),
        };
      },
    };
  },
  async batch(statements) {
    sqlite.exec("BEGIN");
    try {
      for (const statement of statements) statement.run();
      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  },
};
const stored = new Map();
const concurrentBucket = {
  async put(key, html) {
    stored.set(key, html);
    // The judge completes while the revision upload is in flight.
    await appendProjectMessage(concurrentD1, "revision", "judge", "review of v1");
  },
  async delete(key) {
    stored.delete(key);
  },
};
const version = await saveDeckVersion(
  concurrentD1, concurrentBucket, "revision", "<html>v2</html>", "revise",
  { user: "instruction", assistant: "revised deck" },
);
assert.equal(version, 2);
assert.equal(stored.get("decks/revision/2.html"), "<html>v2</html>");
const project = sqlite.prepare("SELECT current_version, status FROM projects WHERE id = 'revision'").get();
assert.equal(project.current_version, 2);
assert.equal(project.status, "ready");
const messages = sqlite.prepare("SELECT seq, role, content FROM messages ORDER BY seq").all();
assert.deepEqual(messages.map(({ seq, role, content }) => [seq, role, content]), [
  [1, "judge", "review of v1"],
  [2, "user", "instruction"],
  [3, "assistant", "revised deck"],
]);
sqlite.close();
console.log("PASS concurrent judge and revision persist without losing messages or deck");
