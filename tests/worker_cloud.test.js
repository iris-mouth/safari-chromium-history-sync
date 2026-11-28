import test from "node:test";
import assert from "node:assert/strict";

let instance = 0;
const runtimeKey = "browser_runtime_v1";

async function harness(t, { capabilities = ["cloud-delivery-v1"], loseAck, failAdd = false,
  failIntent = false, noImport = false, cancelAck = false, failPublish = false,
  events, delayedVisitIds = [] } = {}) {
  const stored = {};
  const listeners = {};
  const requests = [];
  const visits = new Map();
  const alarms = new Map();
  const event = { eventId: "safari-event", sequence: 1, url: "https://example.com/from-safari" };
  let queue = noImport ? [] : events ?? [event];
  const cancelled = new Set();
  const missingSafariEvents = new Set();
  const reservations = new Map();
  const delayed = new Set(delayedVisitIds);
  const writes = [];
  const originalChrome = globalThis.chrome;
  const originalTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setTimeout = (...args) => {
    const timer = originalTimeout(...args);
    timer.unref();
    timers.push(timer);
    return timer;
  };
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    globalThis.setTimeout = originalTimeout;
    globalThis.chrome = originalChrome;
  });
  globalThis.chrome = {
    storage: { local: {
      async getKeys() { return Object.keys(stored); },
      async get(key) { return { [key]: structuredClone(stored[key]) }; },
      async set(values) {
        if (failIntent && values[runtimeKey]?.pendingEvidence?.[event.eventId]) {
          throw new Error("intent storage unavailable");
        }
        Object.assign(stored, structuredClone(values));
      },
      async remove(key) { delete stored[key]; },
    } },
    history: {
      onVisited: { addListener(callback) { listeners.visited = callback; } },
      onVisitRemoved: { addListener(callback) { listeners.removed = callback; } },
      async getVisits({ url }) {
        return structuredClone((visits.get(url) ?? []).filter(visit => !delayed.has(visit.visitId)));
      },
      async addUrl({ url }) {
        assert.ok(Object.values(stored[runtimeKey].pendingEvidence).some(pending => pending.url === url),
          "durable intent precedes addUrl");
        const visit = { visitId: String(writes.length + 1), visitTime: Date.now() };
        writes.push({ url, ...visit });
        visits.set(url, [...(visits.get(url) ?? []), visit]);
        if (failAdd) throw new Error("accepted write, rejected response");
      },
    },
    runtime: {
      getManifest() { return { version: "6.0" }; },
      onMessage: { addListener(callback) { listeners.message = callback; } },
      onInstalled: { addListener(callback) { listeners.installed = callback; } },
      onStartup: { addListener(callback) { listeners.startup = callback; } },
      async sendNativeMessage(host, message) {
        requests.push(structuredClone(message));
        if (message.operation === "collectionPolicy") return { revision: "fixture", collect: true, sync: true };
        if (message.operation === "candidateVisits") return [];
        if (message.operation === "collectRemoval") return { state: "removed" };
        if (message.operation === "collectVisits" && !failPublish) return { state: "collected" };
        if (message.operation === "collectVisits" && failPublish) throw new Error("Agent stopped");
        if (message.operation === "pull") {
          const afterSequence = message.afterSequence ?? 0;
          queue = queue.filter(event => event.sequence <= afterSequence || !missingSafariEvents.has(event.eventId));
          const pending = queue.filter(event => event.sequence > afterSequence);
          const limit = Math.max(1, Math.min(message.limit ?? 128, 128));
          const page = pending.slice(0, limit);
          if (message.capabilities?.includes("cloud-delivery-v1")) {
            const now = Date.now();
            for (const { eventId } of page) {
              if (!reservations.has(eventId)) reservations.set(eventId, now);
            }
          }
          return { type: "page", stream: "safariToBrowser", events: page,
            hasMore: page.length < pending.length, ...(capabilities ? { capabilities } : {}) };
        }
        if (message.operation === "ack") {
          if (cancelAck) queue = [];
          if (cancelAck || message.localReceipts?.some(receipt => cancelled.has(receipt.eventId))) {
            return { type: "error", code: "CLOUD_DELIVERY_CANCELLED" };
          }
          const prefix = queue.filter(event => event.sequence <= message.throughSequence);
          if (prefix.length && message.localReceipts) {
            assert.deepEqual(message.localReceipts.map(({ eventId, sequence }) => ({ eventId, sequence })),
              prefix.map(({ eventId, sequence }) => ({ eventId, sequence })));
          }
          if (loseAck !== "beforeCommit") queue = queue.slice(prefix.length);
          if (loseAck) { loseAck = undefined; throw new Error("ACK response lost"); }
          return { type: "receipt", status: "ACKNOWLEDGED", throughSequence: message.throughSequence };
        }
        if (message.operation === "cloudRemoval") {
          queue = queue.filter(event => {
            const reservedAt = reservations.get(event.eventId);
            const matches = message.allHistoryRemoved || message.removedURLs.includes(event.url);
            return reservedAt === undefined || reservedAt > message.removedAt + 1 || !matches;
          });
          return { type: "receipt", status: "REMOVAL_RECORDED" };
        }
        if (message.operation === "outcome") {
          queue = queue.filter(event => event.eventId !== message.eventId);
          return { type: "receipt", status: "RECOVERY_RECORDED" };
        }
        return { type: "receipt", status: "ACCEPTED", throughSequence: message.events?.at(-1)?.sequence ?? 0 };
      },
    },
    alarms: {
      onAlarm: { addListener(callback) { listeners.alarm = callback; } },
      async get(name) { return alarms.get(name); },
      async create(name, info) { alarms.set(name, { name, ...info }); },
    },
  };
  async function restart() { return import(`../extension/worker.js?cloud-test=${++instance}`); }
  const worker = await restart();
  return { worker, restart, event, stored, visits, requests, listeners, alarms, writes,
    get adds() { return writes.length; },
    get acks() { return requests.filter(request => request.operation === "ack"); },
    reveal(visitId = "1") { delayed.delete(visitId); },
    removeFromSafari(eventId) { missingSafariEvents.add(eventId); },
    isReserved(eventId) { return reservations.has(eventId); },
    cancel(eventId) {
      cancelled.add(eventId);
      queue = queue.filter(event => event.eventId !== eventId);
    },
    resumeAgent() { failPublish = false; },
    due(eventId = event.eventId) { stored[runtimeKey].pendingEvidence[eventId].dueAt = 0; },
  };
}

function safariEvents(count, urlAt = sequence => `https://example.com/from-safari/${sequence}`) {
  return Array.from({ length: count }, (_, index) => ({
    sequence: index + 1, eventId: `safari-${index + 1}`, url: urlAt(index + 1),
  }));
}

test("visible Safari visits are acknowledged in batches of at most 16 without an alarm", async t => {
  const events = safariEvents(19);
  const h = await harness(t, { events });
  const timers = [];
  globalThis.setTimeout = callback => timers.push(callback);
  await h.worker.exchange();
  assert.deepEqual(h.acks.map(ack => ack.throughSequence), [16]);
  assert.equal(h.adds, 16);
  assert.equal(timers.length, 1);
  await timers.shift()();
  assert.deepEqual(h.acks.map(ack => ack.throughSequence), [16, 19]);
  assert.deepEqual(h.writes.map(visit => visit.url), events.map(event => event.url));
  assert.deepEqual(h.acks.flatMap(ack => ack.localReceipts),
    events.map(({ sequence, eventId }, index) => ({
      sequence, eventId, visitId: h.writes[index].visitId, visitTime: h.writes[index].visitTime,
    })));
  assert.equal(timers.length, 0);
});

test("a Safari visit removed after the first Edge write is skipped by the next pull", async t => {
  const events = safariEvents(3);
  const h = await harness(t, { events });
  const add = chrome.history.addUrl;
  chrome.history.addUrl = async details => {
    await add(details);
    if (details.url === events[0].url) h.removeFromSafari(events[1].eventId);
  };

  await h.worker.exchange();
  assert.deepEqual(h.writes.map(visit => visit.url), [events[0].url, events[2].url]);
  assert.deepEqual(h.acks.flatMap(ack => ack.localReceipts).map(receipt => receipt.eventId),
    [events[0].eventId, events[2].eventId]);
  assert.equal(h.requests.filter(request => request.operation === "candidateVisits").length, 1);
});

test("a rolling reservation lets Edge remove visit 129 while writing visit 4", async t => {
  const events = safariEvents(135);
  const h = await harness(t, { events });
  const removedEvent = events[128];
  h.visits.set(removedEvent.url, [{ visitId: "old", visitTime: Date.now() - 60_000 }]);
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });
  const timers = new Map();
  let nextTimer = 0;
  globalThis.setTimeout = (callback, delay) => {
    const timer = ++nextTimer;
    timers.set(timer, { callback, delay });
    return timer;
  };
  t.mock.method(globalThis, "clearTimeout", timer => { timers.delete(timer); });
  const add = chrome.history.addUrl;
  let removed;
  const reservationStatus = [];
  chrome.history.addUrl = async details => {
    await add(details);
    if (h.adds === 1 || h.adds === 4) {
      reservationStatus.push(h.isReserved(removedEvent.eventId));
    }
    if (h.adds === 4) {
      h.visits.delete(removedEvent.url);
      removed = h.listeners.removed({ allHistory: false, urls: [removedEvent.url] });
    }
  };

  await h.listeners.startup();
  assert.ok(removed);
  await removed;
  for (let step = 0; step < 16 && timers.size; step++) {
    const [id, timer] = timers.entries().next().value;
    timers.delete(id);
    now += timer.delay;
    await timer.callback();
  }
  const remaining = events.filter(event => event !== removedEvent);
  assert.deepEqual(h.writes.map(visit => visit.url), remaining.map(event => event.url));
  assert.deepEqual(reservationStatus, [false, true]);
  assert.deepEqual(h.requests.find(request => request.operation === "cloudRemoval")?.removedURLs, [removedEvent.url]);
  assert.deepEqual(h.acks.flatMap(ack => ack.localReceipts).map(receipt => receipt.eventId),
    remaining.map(event => event.eventId));
  assert.ok(h.acks.every(ack => ack.localReceipts.length <= 16));
  assert.equal(timers.size, 0);
});

test("a delayed visit blocks later writes while the confirmed prefix is acknowledged", async t => {
  const events = safariEvents(3);
  const h = await harness(t, { events, delayedVisitIds: ["2"] });
  const timers = [];
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });
  globalThis.setTimeout = (callback, delay) => timers.push({ callback, delay });

  await h.worker.exchange();
  assert.deepEqual(h.writes.map(visit => visit.url), events.slice(0, 2).map(event => event.url));
  assert.deepEqual(h.acks.map(ack => ack.throughSequence), [1]);

  h.reveal("2");
  for (let step = 0; step < 3 && timers.length && h.adds < 3; step++) {
    const timer = timers.shift();
    now += timer.delay;
    await timer.callback();
  }
  assert.deepEqual(h.writes.map(visit => visit.url), events.map(event => event.url));
  assert.deepEqual(h.acks.flatMap(ack => ack.localReceipts).map(receipt => receipt.visitId), ["1", "2", "3"]);
});

test("a same-URL event waits for a new visit when its pre-write history omits the preceding import", async t => {
  const events = safariEvents(2, () => "https://example.com/same-url");
  const h = await harness(t, { events, delayedVisitIds: ["2"] });
  const getVisits = chrome.history.getVisits;
  let readsAfterFirstWrite = 0;
  chrome.history.getVisits = async details => {
    const visits = await getVisits(details);
    if (h.adds === 1 && ++readsAfterFirstWrite === 2) {
      assert.deepEqual(visits.map(visit => visit.visitId), ["1"]);
      return [];
    }
    return visits;
  };

  await h.worker.exchange();
  assert.equal(readsAfterFirstWrite, 2);
  assert.equal(h.adds, 2);
  assert.deepEqual(h.acks.map(ack => ack.throughSequence), [1]);

  h.reveal("2");
  h.due(events[1].eventId);
  await h.worker.exchange();
  assert.equal(h.adds, 2);
  assert.deepEqual(h.acks.flatMap(ack => ack.localReceipts)
    .map(({ eventId, visitId }) => [eventId, visitId]), [["safari-1", "1"], ["safari-2", "2"]]);
});

test("a restarted worker resends the full receipt prefix after an ACK response is lost", async t => {
  const events = safariEvents(4);
  const h = await harness(t, { events, loseAck: "afterCommit" });
  await assert.rejects(h.worker.exchange(), /ACK response lost/);
  const [lost] = h.acks;
  assert.equal(lost.throughSequence, 4);
  assert.deepEqual(lost.localReceipts.map(receipt => receipt.visitId), ["1", "2", "3", "4"]);

  await (await h.restart()).exchange();
  assert.deepEqual(h.acks, [lost, lost]);
  assert.equal(h.adds, 4);
});

test("a mismatched ACK sequence leaves the full batch available to resend", async t => {
  const h = await harness(t, { events: safariEvents(3) });
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = async (host, message) => {
    const response = await native(host, message);
    if (message.operation === "ack" && h.acks.length === 1) {
      return { ...response, throughSequence: message.throughSequence - 1 };
    }
    return response;
  };

  await h.worker.exchange();
  const [first] = h.acks;
  assert.equal(first.throughSequence, 3);
  assert.deepEqual(first.localReceipts.map(receipt => receipt.visitId), ["1", "2", "3"]);
  const restarted = await h.restart();
  await restarted.exchange();
  await restarted.exchange();
  assert.deepEqual(h.acks, [first, first]);
  assert.equal(h.adds, 3);
});

test("recovery reports a deleted middle visit before acknowledging the rest of the saved batch", async t => {
  const events = safariEvents(3);
  const h = await harness(t, { events, loseAck: "beforeCommit" });
  await assert.rejects(h.worker.exchange(), /ACK response lost/);
  h.visits.delete(events[1].url);

  const restarted = await h.restart();
  await restarted.exchange();
  await restarted.exchange();
  const recovery = h.requests.filter(request => ["ack", "outcome"].includes(request.operation)).slice(1);
  assert.deepEqual(recovery.map(request => request.operation === "ack"
    ? request.localReceipts.map(receipt => receipt.visitId)
    : [request.outcome, request.eventId]), [["1"], ["LOCAL_REMOVED", "safari-2"], ["3"]]);
  assert.equal(h.adds, 3);
});

test("a cancelled member does not discard the other confirmed visits in a rejected batch", async t => {
  const events = safariEvents(4);
  const h = await harness(t, { events });
  const native = chrome.runtime.sendNativeMessage;
  const accepted = [];
  let rejected;
  chrome.runtime.sendNativeMessage = async (host, message) => {
    if (message.operation === "ack" && !rejected) h.cancel(events[1].eventId);
    const response = await native(host, message);
    if (message.operation === "ack") {
      if (response.status === "ACKNOWLEDGED") accepted.push(...message.localReceipts);
      else if (!rejected) rejected = message;
    }
    return response;
  };

  await h.worker.exchange();
  await h.worker.exchange();
  assert.ok(rejected, "the Agent rejected the multi-event ACK");
  assert.deepEqual(rejected.localReceipts.map(receipt => receipt.eventId), events.map(event => event.eventId));
  assert.deepEqual(accepted.map(({ eventId, visitId }) => [eventId, visitId]),
    [["safari-1", "1"], ["safari-3", "3"], ["safari-4", "4"]]);
  assert.equal(h.adds, 4);
});

test("a removal received while saving the next intent stops the write and preserves the batch remainder", async t => {
  const events = safariEvents(3);
  const h = await harness(t, { events });
  const save = chrome.storage.local.set;
  const native = chrome.runtime.sendNativeMessage;
  const removedEvent = events[1];
  h.visits.set(removedEvent.url, [{ visitId: "old", visitTime: Date.now() - 60_000 }]);
  let removed;
  chrome.runtime.sendNativeMessage = (host, message) => {
    if (message.operation === "cloudRemoval") assert.equal(h.adds, 1);
    return native(host, message);
  };
  chrome.storage.local.set = async values => {
    await save(values);
    if (!removed && values[runtimeKey]?.pendingEvidence[removedEvent.eventId]) {
      h.visits.delete(removedEvent.url);
      removed = h.listeners.removed({ allHistory: false, urls: [removedEvent.url] });
    }
  };

  await h.listeners.startup();
  assert.deepEqual(h.writes.map(visit => visit.url), [events[0].url]);
  assert.ok(removed);
  await removed;
  await h.worker.exchange();
  assert.deepEqual(h.writes.map(visit => visit.url), [events[0].url, events[2].url]);
  assert.deepEqual(h.requests.find(request => request.operation === "cloudRemoval").removedURLs, [removedEvent.url]);
  assert.deepEqual(h.acks.flatMap(ack => ack.localReceipts).map(receipt => receipt.eventId), ["safari-1", "safari-3"]);
});

test("two Safari events for one URL get separate receipts while an intervening Edge visit is collected once", async t => {
  const url = "https://example.com/same-url";
  const events = safariEvents(2, () => url);
  const h = await harness(t, { events });
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });
  const add = chrome.history.addUrl;
  const notifications = [];
  chrome.history.addUrl = async details => {
    await add(details);
    notifications.push(h.listeners.visited({ url, lastVisitTime: now++ }));
    if (h.adds === 1) {
      h.visits.get(url).push({ visitId: "100", visitTime: now });
      notifications.push(h.listeners.visited({ url, lastVisitTime: now++ }));
    }
  };

  await h.listeners.startup();
  await Promise.all(notifications);
  await h.worker.exchange();
  assert.equal(h.adds, 2);
  assert.deepEqual(h.acks.map(ack => ack.throughSequence), [2]);
  assert.deepEqual(h.acks[0].localReceipts.map(({ eventId, visitId }) => [eventId, visitId]),
    [["safari-1", "1"], ["safari-2", "2"]]);
  assert.deepEqual(h.requests.filter(request => request.operation === "collectVisits")
    .flatMap(request => request.visits.map(visit => visit.visitId)), ["100"]);
});

test("a worker restart restores a missing periodic alarm without postponing an existing one", async t => {
  const h = await harness(t, { noImport: true });
  await h.listeners.installed();
  const existing = h.alarms.get("resolve-browser-history");
  h.alarms.delete("exchange-history");
  await h.restart();
  assert.ok(h.alarms.get("exchange-history")?.periodInMinutes > 0);
  assert.equal(h.alarms.get("resolve-browser-history"), existing);
});

test("delayed local evidence is checked on its retry deadline without another alarm", async t => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  const timers = [];
  const originalNow = Date.now;
  let now = Date.now();
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });
  globalThis.setTimeout = (callback, delay) => timers.push({ callback, delay });
  await h.worker.exchange();
  async function fire() {
    const timer = timers.shift();
    assert.ok(timer, "a retry is scheduled while local evidence is pending");
    now += timer.delay;
    await timer.callback();
  }
  await fire();
  h.reveal();
  await fire();
  assert.equal(h.requests.find(request => request.operation === "ack")?.throughSequence, 1);
  assert.equal(h.adds, 1);
  assert.equal(timers.length, 0);
});

test("a receipt timer honors a newly paused sync policy and pending evidence resumes once", async t => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  let sync = true;
  const timers = [];
  globalThis.setTimeout = callback => timers.push(callback);
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = (host, message) => message.operation === "collectionPolicy"
    ? { revision: "fixture", collect: true, sync } : native(host, message);
  await h.worker.exchange();
  h.reveal();
  h.due();
  sync = false;
  await timers.shift()();
  assert.equal(h.requests.filter(request => request.operation === "ack").length, 0);
  sync = true;
  await h.worker.exchange();
  assert.equal(h.requests.filter(request => request.operation === "ack").length, 1);
  assert.equal(h.adds, 1);
});

test("the first receipt identifies the imported visit after a burst of over 64 real visits", async t => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  await h.worker.exchange();
  const imported = h.visits.get(h.event.url)[0];
  for (let id = 2; id <= 70; id++) {
    h.visits.get(h.event.url).push({ visitId: String(id), visitTime: imported.visitTime + id });
  }
  await h.listeners.visited({ url: h.event.url, lastVisitTime: imported.visitTime + 70 });
  h.reveal();
  h.due();
  await h.worker.exchange();
  const acks = h.requests.filter(request => request.operation === "ack");
  assert.equal(acks[0]?.localReceipts[0].visitId, imported.visitId);
  await h.worker.exchange();
  assert.equal(h.requests.filter(request => request.operation === "collectVisits").flatMap(request => request.visits).length, 69);
});

test("an upgraded worker excludes older visits omitted from a legacy 64-ID snapshot", async t => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  const before = Array.from({ length: 70 }, (_, index) => ({
    visitId: String(100 + index), visitTime: Date.now() - 100,
  }));
  h.visits.set(h.event.url, before);
  await h.worker.exchange();
  const actual = h.visits.get(h.event.url).at(-1);
  const pending = h.stored[runtimeKey].pendingEvidence[h.event.eventId];
  pending.preVisitIds = before.slice(-64).reverse().map(visit => visit.visitId);
  delete pending.preVisitIdsComplete;
  h.visits.set(h.event.url, before);
  h.due();
  const worker = await h.restart();
  await worker.verifyEvidence();
  assert.equal(h.requests.filter(request => request.operation === "ack").length, 0);
  h.visits.set(h.event.url, [...before, actual]);
  h.reveal();
  h.due();
  await worker.verifyEvidence();
  assert.equal(h.requests.find(request => request.operation === "ack").localReceipts[0].visitId, actual.visitId);
});

test("a newly notified visit reaches Safari delivery without waiting for a periodic alarm", async t => {
  const h = await harness(t, { noImport: true });
  const timers = [];
  globalThis.setTimeout = callback => timers.push(callback);
  h.visits.set(h.event.url, [{ visitId: "8", visitTime: 1000 }]);
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = (host, message) => message.operation === "candidateVisits"
    ? [{ event: "browser-event", nativeID: "8", url: h.event.url, visitTime: 1000 }]
    : native(host, message);
  await h.listeners.visited({ url: h.event.url, lastVisitTime: 1000 });
  while (timers.length) await timers.shift()();
  assert.deepEqual(h.requests.find(request => request.operation === "pull")?.confirmed, ["browser-event"]);
});

test("several first visits coalesced while the Agent is down survive restart without importing old history", async t => {
  const h = await harness(t, { noImport: true });
  await h.worker.exchange();
  const url = h.event.url;
  h.visits.set(url, [{ visitId: "1", visitTime: 500 }]);
  const native = chrome.runtime.sendNativeMessage;
  let collecting = false;
  chrome.runtime.sendNativeMessage = (host, message) => message.operation === "collectVisits" && !collecting
    ? { type: "error", code: "SOURCE_NOT_READY" } : native(host, message);
  for (let id = 2; id <= 4; id++) {
    h.visits.get(url).push({ visitId: String(id), visitTime: id * 1000 });
    await h.listeners.visited({ url, lastVisitTime: id * 1000 });
  }
  collecting = true;
  await (await h.restart()).exchange();
  const events = h.requests.filter(request => request.operation === "collectVisits").flatMap(request => request.visits);
  assert.deepEqual(events.map(visit => visit.visitId).sort(), ["2", "3", "4"]);
});

test("a deletion received during a pull cancels the reserved URL before history.addUrl", async t => {
  const h = await harness(t);
  let removed;
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = async (host, message) => {
    const response = await native(host, message);
    if (message.operation === "pull" && !removed) {
      removed = h.listeners.removed({ allHistory: false, urls: [h.event.url] });
    }
    return response;
  };
  await h.listeners.startup();
  await removed;
  await h.worker.exchange();
  assert.equal(h.adds, 0);
  assert.deepEqual(h.requests.find(request => request.operation === "cloudRemoval")?.removedURLs, [h.event.url]);
});

test("a waking worker resumes the saved evidence deadline before its periodic alarm", async t => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  const timers = [];
  globalThis.setTimeout = callback => timers.push(callback);
  await h.worker.exchange();
  timers.length = 0;
  h.reveal();
  h.due();
  await h.restart();
  assert.ok(timers.length, "the restarted worker schedules the saved receipt");
  await timers.shift()();
  assert.equal(h.requests.filter(request => request.operation === "ack").length, 1);
  assert.equal(h.adds, 1);
});

test("a retry after a long worker suspension skips elapsed evidence deadlines", async t => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  const now = Date.now();
  await h.worker.exchange();
  h.visits.delete(h.event.url);
  const originalNow = Date.now;
  Date.now = () => now + 60_000;
  t.after(() => { Date.now = originalNow; });
  await (await h.restart()).exchange();
  assert.equal(h.adds, 2, "the still queued visit is retried once the recovery window has elapsed");
  assert.deepEqual(h.acks.flatMap(ack => ack.localReceipts).map(receipt => receipt.visitId), ["2"]);
  await h.worker.exchange();
  assert.equal(h.adds, 2);
});

test("a failed local collection cannot be covered up by a Safari receipt for the same URL", async t => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  let ready = false;
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = (host, message) => message.operation === "collectVisits" && !ready
    ? { type: "error", code: "SOURCE_NOT_READY" } : native(host, message);
  h.visits.set(h.event.url, [{ visitId: "80", visitTime: 1000 }]);
  await h.listeners.visited({ url: h.event.url, lastVisitTime: 1000 });
  await h.worker.exchange();
  assert.equal(h.adds, 1, "a delayed outbound visit leaves inbound delivery available");
  h.reveal();
  h.due();
  await h.worker.verifyEvidence();
  ready = true;
  await h.worker.exchange();
  assert.deepEqual(h.requests.filter(request => request.operation === "collectVisits")
    .flatMap(request => request.visits.map(visit => visit.visitId)), ["80"]);
  assert.equal(h.adds, 1);
});

test("deleting a pending import while collection is paused prevents its retry after resume", async t => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  let enabled = true;
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = (host, message) => message.operation === "collectionPolicy"
    ? { revision: "fixture", collect: enabled, sync: enabled } : native(host, message);
  await h.worker.exchange();
  enabled = false;
  await h.worker.exchange();
  h.visits.delete(h.event.url);
  await h.listeners.removed({ allHistory: false, urls: [h.event.url] });
  const pending = h.stored[runtimeKey].pendingEvidence[h.event.eventId];
  pending.attempt = 5;
  pending.dueAt = 0;
  enabled = true;
  await h.worker.exchange();
  assert.equal(h.adds, 1);
  assert.equal(h.requests.find(request => request.operation === "outcome")?.outcome, "LOCAL_REMOVED");
});

test("an explicit disabled policy rolls back a new visit marked with the old policy", async t => {
  const h = await harness(t, { noImport: true });
  await h.worker.exchange();
  let enabled = false;
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = (host, message) => message.operation === "collectionPolicy"
    ? { revision: "fixture", collect: enabled, sync: enabled } : native(host, message);
  h.visits.set(h.event.url, [{ visitId: "2", visitTime: 1000 }]);
  await h.listeners.visited({ url: h.event.url, lastVisitTime: 1000 });
  enabled = true;
  await h.worker.exchange();
  assert.equal(h.requests.filter(request => request.operation === "collectVisits").length, 0);
});

test("a new history deletion reaches the collector without another periodic alarm", async t => {
  const h = await harness(t, { noImport: true });
  await h.worker.exchange();
  const timers = [];
  globalThis.setTimeout = callback => timers.push(callback);
  await h.listeners.removed({ allHistory: false, urls: [h.event.url] });
  while (timers.length) await timers.shift()();
  assert.deepEqual(h.requests.find(request => request.operation === "collectRemoval")?.removedURLs, [h.event.url]);
});

test("collection drains dirty visits while a paused sync still owes a cloud removal", async t => {
  const h = await harness(t, { noImport: true });
  await h.worker.exchange();
  let localReady = false;
  let syncing = true;
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = (host, message) => {
    if (message.operation === "collectionPolicy") return { revision: "fixture", collect: true, sync: syncing };
    if (message.operation === "collectVisits" && !localReady) return { type: "error", code: "SOURCE_NOT_READY" };
    if (message.operation === "cloudRemoval" && !syncing) return { type: "error", code: "UNAVAILABLE" };
    return native(host, message);
  };
  h.visits.set(h.event.url, [{ visitId: "5", visitTime: 1000 }]);
  await h.listeners.visited({ url: h.event.url, lastVisitTime: 1000 });
  await h.listeners.removed({ urls: ["https://example.test/removed"], allHistory: false });
  syncing = false;
  localReady = true;
  await h.worker.exchange();
  assert.equal(h.requests.filter(request => request.operation === "collectVisits").length, 1);
  syncing = true;
  await h.worker.exchange();
  assert.equal(h.requests.filter(request => request.operation === "cloudRemoval").length, 1);
  assert.equal(h.requests.filter(request => request.operation === "collectRemoval").length, 1);
});

test("a visit and removal too large for native transport leave other URLs deliverable", async t => {
  const h = await harness(t, { noImport: true });
  const large = "https://example.test/" + "x".repeat(525_000);
  const good = h.event.url;
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = (host, message) => {
    if (JSON.stringify(message).length >= 512 * 1024) return { type: "error", code: "INVALID_FRAME" };
    return native(host, message);
  };
  for (const [url, visitId] of [[large, "1"], [good, "2"]]) {
    h.visits.set(url, [{ visitId, visitTime: 1000 }]);
    await h.listeners.visited({ url, lastVisitTime: 1000 });
  }
  await h.listeners.removed({ allHistory: false, urls: [large, good] });
  await h.worker.exchange();
  assert.deepEqual(h.requests.filter(request => request.operation === "collectVisits")
    .flatMap(request => request.visits.map(visit => visit.visitId)), ["2"]);
  for (const operation of ["collectRemoval", "cloudRemoval"]) {
    const removals = h.requests.filter(request => request.operation === operation);
    assert.deepEqual(removals.flatMap(request => request.removedURLs), [good]);
    assert.ok(removals.every(request => request.allHistoryRemoved === false));
  }
});

test("an empty continuation page drains browser candidates and stops after the final page", async t => {
  const h = await harness(t, { noImport: true });
  const timers = [];
  globalThis.setTimeout = callback => timers.push(callback);
  const native = chrome.runtime.sendNativeMessage;
  let pulls = 0;
  chrome.runtime.sendNativeMessage = (host, message) => message.operation === "pull"
    ? { type: "page", events: [], hasMore: ++pulls === 1, capabilities: ["cloud-delivery-v1"] }
    : native(host, message);
  await h.worker.exchange();
  assert.equal(timers.length, 1);
  await timers.shift()();
  assert.equal(pulls, 2);
  assert.equal(timers.length, 0);
});

test("worker persists exact local evidence before ACK and retries a lost ACK after restart without another visit", async (t) => {
  const h = await harness(t, { loseAck: "afterCommit", delayedVisitIds: ["1"] });
  await h.worker.exchange();
  h.reveal();
  h.due();
  await assert.rejects(h.worker.verifyEvidence(), /ACK response lost/);
  const saved = structuredClone(h.stored[runtimeKey].pendingEvidence[h.event.eventId].localReceipt);
  assert.equal(saved.visitId, "1");
  assert.equal(h.stored[runtimeKey].visitMarkers[h.event.url], "1");
  const restarted = await h.restart();
  await restarted.verifyEvidence();
  assert.equal(h.adds, 1);
  const acks = h.requests.filter((request) => request.operation === "ack");
  assert.equal(acks.length, 2);
  assert.deepEqual(acks[0].localReceipts, [saved]);
  assert.deepEqual(acks[1].localReceipts, [saved]);
  assert.deepEqual(h.stored[runtimeKey].pendingEvidence, {});
});

test("worker reports explicit history removal and never retries the removed import", async (t) => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  await h.worker.exchange();
  h.visits.set(h.event.url, []);
  await h.listeners.removed({ allHistory: false, urls: [h.event.url] });
  await h.worker.exchange();
  assert.equal(h.adds, 1);
  assert.deepEqual(h.requests.find((request) => request.operation === "cloudRemoval").removedURLs, [h.event.url]);
  assert.equal(h.requests.find((request) => request.operation === "outcome").outcome, "LOCAL_REMOVED");
  assert.deepEqual(h.stored[runtimeKey].pendingEvidence, {});
});

test("worker resolves an ambiguous addUrl failure by querying evidence", async (t) => {
  const h = await harness(t, { failAdd: true });
  await h.worker.exchange();
  assert.equal(h.adds, 1);
  assert.equal(h.requests.find((request) => request.operation === "ack").localReceipts[0].visitId, "1");
});

test("an account-rebound probe releases the worker without undoing or repeating its local visit", async (t) => {
  const h = await harness(t, { cancelAck: true });
  await h.worker.exchange();
  await h.worker.exchange();
  assert.deepEqual(h.stored[runtimeKey].pendingEvidence, {});
  assert.equal(h.stored[runtimeKey].visitMarkers[h.event.url], "1");
  await h.worker.exchange();
  assert.equal(h.adds, 1);
});

test("worker does not invoke the writer when the durable intent cannot be saved", async (t) => {
  const h = await harness(t, { failIntent: true });
  await assert.rejects(h.worker.exchange(), /intent storage unavailable/);
  assert.equal(h.adds, 0);
});

test("full local storage can reclaim old visit markers while preserving a pending receipt and a new visit", async t => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  await h.worker.exchange();
  const state = h.stored[runtimeKey];
  state.visitMarkers["https://settled.example/" + "x".repeat(2048)] = "7";
  const quota = Buffer.byteLength(JSON.stringify(state)) + 32;
  const save = chrome.storage.local.set;
  chrome.storage.local.set = async values => {
    if (Buffer.byteLength(JSON.stringify(values[runtimeKey])) > quota) throw new Error("Resource::kQuotaBytes quota exceeded");
    return save(values);
  };
  const url = "https://example.test/new";
  h.visits.set(url, [{ visitId: "11", visitTime: 1000 }]);
  await h.listeners.visited({ url, lastVisitTime: 1000 });
  h.reveal();
  h.due();
  await h.worker.exchange();
  assert.deepEqual(h.requests.filter(request => request.operation === "collectVisits")
    .flatMap(request => request.visits.map(visit => visit.visitId)), ["11"]);
  assert.equal(h.requests.filter(request => request.operation === "ack").length, 1);
  assert.equal(h.adds, 1);
});

test("worker negotiates cloud receipts while retaining the old Agent local ACK format", async (t) => {
  const events = safariEvents(3);
  const h = await harness(t, { capabilities: null, events });
  for (const { eventId, sequence } of events) {
    await h.worker.exchange();
    assert.equal(h.adds, sequence);
    h.due(eventId);
    await h.worker.verifyEvidence();
  }
  assert.deepEqual(h.acks.map(ack => [ack.throughSequence, ack.localReceipts]),
    [[1, undefined], [2, undefined], [3, undefined]]);
  assert.equal(h.stored[runtimeKey].agentCloudTracking, false);
});

test("durable import markers suppress echoes but allow a later real visit to the same URL", async (t) => {
  const h = await harness(t);
  await h.worker.exchange();
  await h.listeners.visited({ url: h.event.url });
  await h.worker.exchange();
  assert.equal(h.requests.filter((request) => request.operation === "collectVisits").length, 0);
  h.visits.get(h.event.url).push({ visitId: "2", visitTime: Date.now() + 10 });
  await h.listeners.visited({ url: h.event.url });
  await h.worker.exchange();
  const published = h.requests.filter((request) => request.operation === "collectVisits");
  assert.equal(published.length, 1);
  assert.equal(published[0].visits[0].url, h.event.url);
  assert.equal(h.adds, 1);
});

test("large browser pages fit the authenticated native transport and leave the remaining prefix queued", async (t) => {
  const h = await harness(t, { noImport: true });
  for (let index = 0; index < 100; index++) {
    const url = `https://example.com/${index}/` + "a".repeat(6000);
    h.visits.set(url, [{ visitId: String(index + 1), visitTime: Date.now() }]);
    await h.listeners.visited({ url });
  }
  await h.worker.exchange();
  const first = h.requests.find((request) => request.operation === "collectVisits");
  assert.ok(new TextEncoder().encode(JSON.stringify(first)).length < 512 * 1024);
  assert.ok(first.visits.length > 0 && first.visits.length < 100);
  await h.worker.exchange();
  await h.worker.exchange();
  const pages = h.requests.filter((request) => request.operation === "collectVisits");
  assert.equal(pages.flatMap((page) => page.visits).length, 100);
  assert.equal(new Set(pages.flatMap((page) => page.visits.map((event) => event.visitId))).size, 100);
});

test("ACK recovery preserves all later visits when the saved receipt is outside the recent evidence window", async (t) => {
  const h = await harness(t, { loseAck: "afterCommit", delayedVisitIds: ["1"] });
  await h.worker.exchange();
  h.reveal();
  h.due();
  await assert.rejects(h.worker.verifyEvidence(), /ACK response lost/);
  const time = h.visits.get(h.event.url)[0].visitTime;
  for (let id = 2; id <= 66; id++) {
    h.visits.get(h.event.url).push({ visitId: String(id), visitTime: time + id });
  }
  await h.listeners.visited({ url: h.event.url });
  const restarted = await h.restart();
  await restarted.verifyEvidence();
  assert.ok(h.stored[runtimeKey].dirtyUrls[h.event.url], "later visits remain dirty after ACK recovery");
  await restarted.exchange();
  const published = h.requests.filter((request) => request.operation === "collectVisits");
  assert.equal(published.flatMap((page) => page.visits).length, 65);
  assert.equal(h.adds, 1, "receipt recovery never repeats the imported visit");
});

test("a cancelled account probe is checked with the Agent before a second addUrl", async (t) => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  await h.worker.exchange();
  h.visits.set(h.event.url, []);
  const pending = h.stored[runtimeKey].pendingEvidence[h.event.eventId];
  pending.attempt = 5;
  pending.deliveryAttempt = 1;
  pending.dueAt = 0;
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = async (host, message) => {
    if (message.operation === "pull") {
      h.requests.push(structuredClone(message));
      return { type: "page", events: [], capabilities: ["cloud-delivery-v1"] };
    }
    return native(host, message);
  };
  await h.worker.verifyEvidence();
  assert.equal(h.adds, 1, "a removed old-binding event must not be inserted again");
  assert.deepEqual(h.stored[runtimeKey].pendingEvidence, {});
});

for (const precedingRemovals of [0, 128, 1024]) {
test(`deleting a reserved URL after ${precedingRemovals} other removals cancels it before insertion`, async (t) => {
  const events = safariEvents(2);
  const [first, second] = events;
  const h = await harness(t, { events, delayedVisitIds: ["1"] });
  h.visits.set(second.url, [{ visitId: "old", visitTime: Date.now() - 10000 }]);
  await h.worker.exchange();
  h.visits.set(second.url, []);
  const removed = Array.from({ length: precedingRemovals }, (_, index) => `https://example.com/removed-${index}`);
  removed.push(second.url);
  await h.listeners.removed({ allHistory: false, urls: removed });
  h.reveal();
  h.due(first.eventId);
  await h.worker.verifyEvidence();
  await h.worker.exchange();
  const removals = h.requests.filter((request) => request.operation === "cloudRemoval");
  assert.deepEqual(removals.flatMap((request) => request.removedURLs), removed);
  assert.deepEqual(h.stored[runtimeKey].removalEvents, []);
  assert.equal(h.adds, 1, "the deleted queued URL never reaches the writer");
});
}

test("removal cutoff is the notification time even when the worker queue is blocked", async (t) => {
  const h = await harness(t);
  await h.worker.exchange();
  const originalNow = Date.now;
  t.after(() => { Date.now = originalNow; });
  const base = originalNow();
  let now = base;
  Date.now = () => now;
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const began = new Promise((resolve) => { entered = resolve; });
  const get = chrome.storage.local.get;
  chrome.storage.local.get = async (key) => { entered(); await gate; return get(key); };
  const earlier = h.listeners.visited({ url: "https://example.com/queue-blocker" });
  await began;
  const removal = h.listeners.removed({ allHistory: false, urls: [h.event.url] });
  now = base + 1000;
  release();
  await earlier;
  await removal;
  await h.worker.exchange();
  assert.equal(h.requests.find((request) => request.operation === "cloudRemoval").removedAt, base);
});

test("an upgraded worker drains a legacy pending ACK before negotiating cloud tracking", async (t) => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  await h.worker.exchange();
  delete h.stored[runtimeKey].agentCloudTracking;
  h.reveal();
  h.due();
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = async (host, message) => {
    if (message.operation === "ack") {
      assert.equal(message.localReceipts, undefined);
    }
    return native(host, message);
  };
  const restarted = await h.restart();
  await restarted.exchange();
  assert.deepEqual(h.stored[runtimeKey].pendingEvidence, {});
  assert.equal(h.stored[runtimeKey].agentCloudTracking, true, "a subsequent pull negotiates the new receipt format");
  assert.equal(h.adds, 1);
});

test("a still-queued delivery retries, but Agent errors preserve it without another write", async (t) => {
  const h = await harness(t, { delayedVisitIds: ["1", "2"] });
  await h.worker.exchange();
  h.visits.set(h.event.url, []);
  const pending = h.stored[runtimeKey].pendingEvidence[h.event.eventId];
  pending.attempt = 5;
  pending.dueAt = 0;
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = async () => ({ type: "error", code: "PROFILE_NOT_ACTIVE" });
  await h.worker.verifyEvidence();
  assert.equal(h.adds, 1);
  assert.ok(h.stored[runtimeKey].pendingEvidence[h.event.eventId]);
  chrome.runtime.sendNativeMessage = native;
  await h.worker.verifyEvidence();
  assert.equal(h.adds, 2);
  assert.equal(h.requests.at(-1).operation, "pull");
  assert.equal(h.requests.at(-1).afterSequence, h.event.sequence - 1);
  assert.equal(h.requests.at(-1).limit, 1);
  h.reveal("2");
  h.due();
  await h.worker.verifyEvidence();
  assert.deepEqual(h.stored[runtimeKey].pendingEvidence, {});
});

test("evidence arriving during retry authorization prevents a duplicate browser visit", async (t) => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  await h.worker.exchange();
  h.visits.set(h.event.url, []);
  const pending = h.stored[runtimeKey].pendingEvidence[h.event.eventId];
  pending.attempt = 5;
  pending.dueAt = 0;
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = async (host, message) => {
    if (message.operation === "pull") {
      h.visits.set(h.event.url, [{ visitId: "late-first-write", visitTime: Date.now() }]);
    }
    return native(host, message);
  };
  await h.worker.verifyEvidence();
  await h.worker.verifyEvidence();
  assert.equal(h.adds, 1);
  assert.equal(h.requests.find((request) => request.operation === "ack").localReceipts[0].visitId, "late-first-write");
});

test("removal notifications cover queued URLs in bounded native messages", async (t) => {
  const h = await harness(t, { noImport: true });
  await h.worker.exchange();
  const urls = Array.from({ length: 130 }, (_, index) => `https://example.com/${index}/` + "x".repeat(7000));
  await h.listeners.removed({ allHistory: false, urls });
  for (let page = 0; page < 3; page++) await h.worker.exchange();
  const removals = h.requests.filter((request) => request.operation === "cloudRemoval");
  assert.deepEqual(removals.flatMap((request) => request.removedURLs), urls);
  for (const removal of removals) {
    assert.ok(removal.removedURLs.length <= 128);
    assert.ok(new TextEncoder().encode(JSON.stringify(removal)).length < 512 * 1024);
  }
});

test("unacknowledged removal batches block exchanges and evidence retries until they are delivered", async (t) => {
  const h = await harness(t, { delayedVisitIds: ["1"] });
  await h.worker.exchange();
  h.visits.set(h.event.url, []);
  const pending = h.stored[runtimeKey].pendingEvidence[h.event.eventId];
  pending.attempt = 5;
  pending.dueAt = 0;
  await h.listeners.removed({ allHistory: false, urls: ["https://example.com/queued-elsewhere"] });
  const native = chrome.runtime.sendNativeMessage;
  chrome.runtime.sendNativeMessage = async (host, message) => message.operation === "cloudRemoval"
    ? { type: "error", code: "UNAVAILABLE" } : native(host, message);
  const pulls = h.requests.filter((request) => request.operation === "pull").length;
  await h.worker.verifyEvidence();
  await h.worker.exchange();
  assert.equal(h.adds, 1, "neither callback nor exchange may write past pending cancellations");
  assert.equal(h.requests.filter((request) => request.operation === "pull").length, pulls);
  assert.equal(h.stored[runtimeKey].removalEvents.length, 1);
  chrome.runtime.sendNativeMessage = native;
  await h.worker.exchange();
  assert.deepEqual(h.stored[runtimeKey].removalEvents, []);
  assert.equal(h.adds, 2, "a still-current retry resumes once cancellation reporting recovers");
});

test("initial capability negotiation reports old removals and refetches before writing a page", async (t) => {
  const h = await harness(t);
  await h.listeners.removed({ allHistory: false, urls: ["https://example.com/previous-removal"] });
  await h.worker.exchange();
  assert.equal(h.adds, 0, "a page fetched before cancellation reporting must not be applied");
  assert.deepEqual(h.requests.map((request) => request.operation).filter(operation => ["pull","cloudRemoval"].includes(operation)), ["pull", "cloudRemoval"]);
  await h.worker.exchange();
  assert.equal(h.adds, 1);
  assert.deepEqual(h.requests.map((request) => request.operation).filter(operation => ["pull","cloudRemoval"].includes(operation)), ["pull", "cloudRemoval", "pull"]);
});


test("queued browser visits are checked against source history before replay", async (t) => {
  const h = await harness(t, { noImport: true, failPublish: true });
  t.mock.method(console, "error", error => assert.match(error.message, /Agent stopped/));
  const url = "https://example.test/removed-while-stopped";
  h.visits.set(url, [{ visitId: "42", visitTime: Date.now() }]);
  await h.listeners.visited({ url, title: "Visit", lastVisitTime: Date.now() });
  await assert.rejects(h.worker.exchange(), /Agent stopped/);
  assert.equal(h.requests.filter((request) => request.operation === "collectVisits").length, 2);
  h.visits.set(url, []);
  h.resumeAgent();
  const restarted = await h.restart();
  await restarted.exchange();
  assert.equal(h.requests.filter((request) => request.operation === "collectVisits").length, 2);
});

test("worker discards only unverifiable legacy visits before exchange", async t => {
  const h = await harness(t, { noImport: true });
  const verified = { eventId: "valid", sourceKey: "https://fixture.test/\n12" };
  h.stored.sync_state_generation_1 = { schemaVersion: 2, browserToSafari: [{eventId:"old"}, verified],
    heldBrowserVisits: [{eventId:"held"}], safariToBrowser: [{eventId:"incoming"}] };
  await h.worker.exchange();
  assert.deepEqual(h.stored.sync_state_generation_1, { schemaVersion: 2, browserToSafari: [verified],
    heldBrowserVisits: [], safariToBrowser: [{eventId:"incoming"}] });
});
