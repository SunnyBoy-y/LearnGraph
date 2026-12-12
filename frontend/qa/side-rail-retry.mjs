// Dependency-free regression harness: exercise the exact callback bodies with
// transport, React and the query cache replaced by test doubles. Node 24+.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../src/features/chat/right-rail-panels.tsx", import.meta.url), "utf8");
function callback(name, next) {
  const from = source.indexOf(`  const ${name} = useCallback(`);
  assert.ok(from >= 0, name);
  const to = source.indexOf(next, from);
  assert.ok(to > from, name);
  const code = source.slice(from, to);
  return code.slice(0, code.lastIndexOf("  );") + 4);
}
const callbacks = stripTypeScriptTypes([
  callback("send", "  const stop ="),
  callback("retryMessage", "  useEffect("),
  callback("handleRailAction", "\n  return ("),
  "({send, retryMessage, handleRailAction})",
].join("\n"));

function setup() {
  let seq = 0;
  const cache = new Map();
  const requests = [];
  const regenerated = [];
  const toasts = [];
  const draftWrites = [];
  const stickerWrites = [];
  const refs = [{ id: "old-source-message" }];
  const deps = {
    useCallback: (fn) => fn,
    uiLocale: () => "zh-CN",
    translateUi: (text) => text,
    structuredClone,
    AbortController,
    inputDraft: "未发送的草稿",
    updateDraft: (draft) => draftWrites.push(draft),
    pendingStickers: [],
    setPendingStickers: (stickers) => { stickerWrites.push(stickers); deps.pendingStickers = stickers; },
    canSend: true, selectedSession: { id: "A", status: "active" }, activeSessionId: "A",
    selection: null, workspaceId: "ws", sourceId: "old-source", excerpts: refs,
    referenceUnavailable: false,
    mountedRef: { current: true },
    streamHandlesRef: { current: new Map() },
    ensureExplanationSession: () => assert.fail("should not create a different side session"),
    persistComposerPrefs: () => {},
    requestPreferences: { model_id: "original-model" },
    createUuid: () => String(++seq),
    messageKey: (id) => id,
    patchMessages: (id, update) => cache.set(id, update(cache.get(id) ?? [])),
    queryClient: { getQueryData: (id) => cache.get(id), invalidateQueries: async () => {} },
    workspaceQueryKey: (...xs) => xs,
    getSessionComposerPrefs: () => ({ searchRoute: "disabled" }),
    setStreaming: () => {},
    railStreamData: (data) => data,
    railStreamEventType: (data) => data.type,
    railStreamError: () => "test failure",
    finalAnswerUpdate: () => ({}),
    isRailMessagePart: () => false,
    appendRailPart: () => assert.fail("no parts in fixture"),
    messages: { get data() { return cache.get("A"); } },
    toast: { error: (message) => toasts.push(message) },
    transportOffline: true,
    async *streamSessionMessage(id, request, options) {
      requests.push({ id, request: structuredClone(request), key: options.headers["Idempotency-Key"] });
      if (deps.transportOffline) throw new Error("network down");
      yield { data: { type: "message.completed" } };
    },
    async *retrySessionMessage(id, messageId) {
      regenerated.push([id, messageId]);
      yield { data: { type: "message.completed" } };
    },
  };
  const context = vm.createContext(deps);
  const api = vm.runInContext(callbacks, context);
  return { ...api, deps, requests, regenerated, draftWrites, stickerWrites, cache, toasts };
}

const image = (fileId) => ({ componentType: "stream_ui", event: "image.follow_up", payload: { fileId, title: "测试图" } });

test("image retry sends the exact original payload despite new context and keeps the draft", async () => {
  const h = setup();
  await h.handleRailAction(image("image-A"));
  const [user, fail] = h.cache.get("A");
  assert.equal(fail.status, "failed");
  assert.equal(h.requests.length, 3);
  assert.equal(new Set(h.requests.map((x) => x.key)).size, 1);
  h.deps.sourceId = "new-source";
  h.deps.excerpts = [{ id: "new-source-message" }];
  h.deps.referenceUnavailable = true;
  h.deps.requestPreferences = { model_id: "new-model" };
  h.deps.transportOffline = false;
  await Promise.all([h.retryMessage(fail), h.retryMessage(fail)]);
  assert.equal(h.requests.length, 4);
  assert.deepEqual(h.requests.at(-1).request, h.requests[0].request);
  assert.deepEqual(h.requests.at(-1).request.file_ids, ["image-A"]);
  assert.deepEqual(h.requests.at(-1).request.conversation_reference.message_ids, ["old-source-message"]);
  assert.equal(h.cache.get("A").length, 2);
  assert.equal(h.cache.get("A")[0], user);
  assert.equal(h.cache.get("A")[1].id, fail.id);
  assert.equal(h.cache.get("A")[1].status, "completed");
  assert.equal(h.draftWrites.length, 0);
});

test("original analysis-only option survives two manual retries", async () => {
  const h = setup();
  await h.handleRailAction({ componentType: "code_trainer", event: "submit", payload: { prompt: "分析这段代码" } });
  await h.retryMessage(h.cache.get("A")[1]);
  h.deps.transportOffline = false;
  await h.retryMessage(h.cache.get("A")[1]);
  assert.equal(h.requests.length, 7);
  assert.ok(h.requests.every((entry) => entry.request.analysis_only === true));
});

test("retry an older UI-action failure without touching the newer image failure", async () => {
  const h = setup();
  await h.handleRailAction({ componentType: "stream_ui", event: "graph.node.explain", componentId: "diagram",
    payload: { revision: 2, node_id: "node-7", view_state: { expanded: ["node-2"] } } });
  await h.handleRailAction(image("image-B"));
  const older = h.cache.get("A")[1];
  const newer = h.cache.get("A")[3];
  h.deps.transportOffline = false;
  await h.retryMessage(older);
  assert.deepEqual(h.requests.at(-1).request.ui_action, h.requests[0].request.ui_action);
  assert.equal(h.requests.at(-1).request.ui_action.node_id, "node-7");
  assert.equal(h.requests.at(-1).request.file_ids, undefined);
  assert.equal(h.cache.get("A")[3], newer);
});

test("stale tab click does not send a request to a different conversation", async () => {
  const h = setup();
  await h.handleRailAction(image("image-A"));
  const fail = h.cache.get("A")[1];
  h.deps.activeSessionId = "B";
  h.deps.selectedSession = { id: "B", status: "active" };
  h.deps.transportOffline = false;
  await h.retryMessage(fail);
  assert.equal(h.requests.length, 3);
  assert.equal(h.cache.has("B"), false);
  assert.equal(h.cache.get("A")[1], fail);
});

test("missing snapshot does not silently substitute a text-only request", async () => {
  const h = setup();
  await h.handleRailAction(image("image-A"));
  const queue = h.cache.get("A");
  delete queue[1].railRetryRequest;
  h.deps.transportOffline = false;
  await h.retryMessage(queue[1]);
  assert.equal(h.requests.length, 3);
  assert.equal(h.cache.get("A").length, 2);
  assert.match(h.toasts.at(-1), /原始请求/);
});

test("server-backed messages still use the existing regenerate endpoint", async () => {
  const h = setup();
  const server = { id: "server-assistant", workspace_id: "ws", session_id: "A", status: "failed", parts: [] };
  h.cache.set("A", [server]);
  await h.retryMessage(server);
  assert.deepEqual(h.regenerated, [["A", "server-assistant"]]);
  assert.equal(h.requests.length, 0);
});

test("sticker-only retry keeps the original request and leaves current draft stickers alone", async () => {
  const h = setup();
  h.deps.inputDraft = "";
  h.deps.pendingStickers = [{ id: "original-sticker", content_hash: "v1", name: "Original" }];
  await h.send();
  const [user, fail] = h.cache.get("A");
  const original = h.requests[0].request;
  assert.equal(original.content, "");
  assert.deepEqual(original.sticker_ids, ["original-sticker"]);
  assert.equal(user.parts.at(-1).data.sticker_id, "original-sticker");
  assert.equal(h.stickerWrites.length, 1);
  const currentStickers = [{ id: "next-sticker", content_hash: "v2", name: "Next" }];
  h.deps.pendingStickers = currentStickers;
  h.deps.inputDraft = "Next draft";
  h.deps.transportOffline = false;
  await h.retryMessage(fail);
  assert.deepEqual(h.requests.at(-1).request, original);
  assert.equal(h.cache.get("A").length, 2);
  assert.equal(h.cache.get("A")[0], user);
  assert.equal(h.cache.get("A")[1].id, fail.id);
  assert.equal(h.draftWrites.length, 1);
  assert.equal(h.stickerWrites.length, 1);
  assert.equal(h.deps.pendingStickers, currentStickers);
  assert.equal(h.deps.inputDraft, "Next draft");
});

test("image actions never consume pending composer stickers on send or retry", async () => {
  const h = setup();
  const stickers = [{ id: "draft-sticker", content_hash: "v1", name: "Draft" }];
  h.deps.pendingStickers = stickers;
  await h.handleRailAction(image("image-A"));
  const fail = h.cache.get("A")[1];
  h.deps.transportOffline = false;
  await h.retryMessage(fail);
  assert.ok(h.requests.every(({ request }) => request.sticker_ids === undefined));
  assert.equal(h.stickerWrites.length, 0);
  assert.equal(h.draftWrites.length, 0);
  assert.equal(h.deps.pendingStickers, stickers);
});
