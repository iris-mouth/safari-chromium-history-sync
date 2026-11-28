import { discardUnverifiableLegacyVisits } from "./chrome_generation_store.js";
import { MAX_PAGE_EVENTS, PROTOCOL_VERSION, isReceipt, isWebUrl } from "./protocol.js";
import {
  hasPendingImport,
  hasVisitNewerThan,
  dirtyVisitDetails,
  importedVisitEvidence,
  preexistingVisitIds,
  unseenVisitsAfterMarker,
  visitSort,
} from "./visit_resolution.js";

const HOST = "io.github.irismouth.safari_chromium_history_sync";
const RESOLVE_ALARM = "resolve-browser-history";
const EXCHANGE_ALARM = "exchange-history";
const RUNTIME_KEY = "browser_runtime_v1";
const EVIDENCE_DELAYS = [1_000, 3_000, 8_000, 18_000, 30_000];
const SAFARI_RECEIPT_LIMIT = 16;
const REMOVAL_BATCHES_PER_EXCHANGE = 8;
const NATIVE_PAGE_BYTES = 512 * 1024;
const REMOVAL_HEADER_BYTES = 1024;
const encoder = new TextEncoder();
let serial = Promise.resolve();
let queuedRemovals = 0;
const queuedVisits = new Set();
let exchangeTimer;
let exchangeAt;
function exclusively(work) {
  const result = serial.then(work);
  serial = result.catch(() => {});
  return result;
}

function scheduleExchange(at = Date.now()) {
  if (exchangeTimer !== undefined) {
    if (exchangeAt <= at) return;
    clearTimeout(exchangeTimer);
  }
  exchangeAt = at;
  exchangeTimer = setTimeout(() => {
    exchangeTimer = undefined;
    return exclusively(exchange).catch(console.error);
  }, Math.max(0, at - Date.now()));
}

function browserFamily() {
  return navigator.userAgent.includes("Edg/") ? "edge" : "chrome";
}

async function runtimeState() {
  const stored = (await chrome.storage.local.get(RUNTIME_KEY))[RUNTIME_KEY];
  if (stored?.profileId) return stored;
  const created = {
    profileId: `${browserFamily()}:${crypto.randomUUID()}`,
    dirtyUrls: {},
    visitMarkers: {},
    pendingEvidence: {},
  };
  await chrome.storage.local.set({ [RUNTIME_KEY]: created });
  return created;
}

async function saveRuntime(state) {
  delete state.cloudOwnedUrls;
  const update = { [RUNTIME_KEY]: state };
  try {
    await chrome.storage.local.set(update);
  } catch (error) {
    if (!/quota.*exceeded/i.test(error.message)) throw error;
    const active = new Set(Object.keys(state.dirtyUrls));
    for (const pending of Object.values(state.pendingEvidence)) active.add(pending.url);
    const settled = Object.keys(state.visitMarkers).filter(url => !active.has(url));
    if (!settled.length) throw error;
    for (const url of settled) delete state.visitMarkers[url];
    await chrome.storage.local.set(update);
  }
}

async function markDirty(state, item) {
  state.dirtyUrls[item.url] = dirtyVisitDetails(item, Date.now(), state.dirtyUrls[item.url]);
  await saveRuntime(state);
}

async function resolveDirtyVisits() {
  const state = await runtimeState();
  let collected = false;
  for (const url of Object.keys(state.dirtyUrls)) {
    if (hasPendingImport(state.pendingEvidence, url)) continue;
    const visits = [...await chrome.history.getVisits({ url })].sort(visitSort);
    const marker = state.visitMarkers[url];
    const dirty = state.dirtyUrls[url];
    const imported = new Set(dirty?.importedVisitIds);
    const unseen = unseenVisitsAfterMarker(visits, marker, dirty?.firstVisitTime)
      .filter(visit => !imported.has(String(visit.visitId))).reverse();
    let offset = 0;
    while (offset < unseen.length) {
      const records = [];
      let bytes = 512;
      while (offset + records.length < unseen.length && records.length < 128) {
        const visit = unseen[offset + records.length];
        const record = { visitId: String(visit.visitId), visitTime: visit.visitTime, url, title: dirty?.title };
        const size = encoder.encode(JSON.stringify(record)).length + 1;
        if (bytes + size > NATIVE_PAGE_BYTES) {
          if (!records.length) {
            offset++;
            continue;
          }
          break;
        }
        records.push(record);
        bytes += size;
      }
      if (!records.length) continue;
      const result = await sendNative({version: PROTOCOL_VERSION, operation: "collectVisits", profileId: state.profileId, visits: records});
      if (result?.state !== "collected") break;
      collected = true;
      offset += records.length;
      state.visitMarkers[url] = records.at(-1).visitId;
      if (offset < unseen.length) await saveRuntime(state);
    }
    if (offset === unseen.length) {
      if (dirty?.lastVisitTime > (visits[0]?.visitTime ?? -Infinity)) {
        if (offset) await saveRuntime(state);
        continue;
      }
      if (visits[0]) state.visitMarkers[url] = String(visits[0].visitId);
      delete state.dirtyUrls[url];
      await saveRuntime(state);
    }
  }
  return collected;
}

async function sendNative(message) {
  const revision = (await runtimeState()).revision;
  if (message.operation === "pull" && message.confirmed === undefined) {
    const candidates = await chrome.runtime.sendNativeMessage(HOST, {version: PROTOCOL_VERSION, operation: "candidateVisits", profileId: message.profileId, revision});
    if (!Array.isArray(candidates)) return candidates;
    message.confirmed = [];
    message.missing = [];
    const byUrl = new Map();
    for (const candidate of candidates) {
      if (!byUrl.has(candidate.url)) byUrl.set(candidate.url, await chrome.history.getVisits({url: candidate.url}));
      const found = byUrl.get(candidate.url).some(visit => String(visit.visitId) === String(candidate.nativeID) && Math.abs(visit.visitTime - candidate.visitTime) <= 1);
      (found ? message.confirmed : message.missing).push(candidate.event);
    }
  }
  if (queuedRemovals && (message.operation === "ack" || message.operation === "outcome")) return;
  return chrome.runtime.sendNativeMessage(HOST, {
    ...message,
    browserFamily: browserFamily(),
    extensionVersion: chrome.runtime.getManifest().version,
    revision,
    capabilities: ["cloud-delivery-v1", "collected-visits-v1"],
  });
}

function isCancelled(response) {
  return response?.type === "error" && response.code === "CLOUD_DELIVERY_CANCELLED";
}

async function visitsForReceipt(url) {
  try {
    return await chrome.history.getVisits({ url });
  } catch {
    return null;
  }
}

async function captureReceipt(state, pending, visits) {
  if (pending.localReceipt) {
    const receipt = pending.localReceipt;
    return visits.some(visit => visit.isLocal !== false && String(visit.visitId) === receipt.visitId
      && visit.visitTime === receipt.visitTime) ? receipt : undefined;
  }
  const evidence = importedVisitEvidence(visits, pending);
  if (!evidence) return;
  const visitId = String(evidence.visitId);
  const url = pending.url;
  let dirty = state.dirtyUrls[url];
  for (const item of queuedVisits) {
    if (item.url === url) dirty = dirtyVisitDetails(item, Date.now(), dirty);
  }
  const marker = state.visitMarkers[url];
  const imported = new Set(dirty?.importedVisitIds);
  const unseen = dirty || marker !== undefined
    ? unseenVisitsAfterMarker([...visits].sort(visitSort), marker, dirty?.firstVisitTime) : [];
  const earlier = unseen.some(visit => visitSort(visit, evidence) > 0 && !imported.has(String(visit.visitId)));
  if (earlier) {
    imported.add(visitId);
    state.dirtyUrls[url] = { ...dirty, importedVisitIds: [...imported] };
  } else {
    state.visitMarkers[url] = visitId;
    if (hasVisitNewerThan(visits, evidence) || dirty?.lastVisitTime > evidence.visitTime) {
      state.dirtyUrls[url] = dirty ?? {};
    } else {
      delete state.dirtyUrls[url];
    }
  }
  pending.localReceipt = { eventId: pending.eventId, sequence: pending.sequence, visitId, visitTime: evidence.visitTime };
  delete pending.preVisitIds;
  delete pending.preVisitIdsComplete;
  await saveRuntime(state);
  return pending.localReceipt;
}

async function writeSafariVisit(state, event) {
  const previous = state.pendingEvidence[event.eventId];
  const visits = await visitsForReceipt(event.url);
  if (queuedRemovals) return;
  if (!visits) {
    scheduleExchange(Date.now() + EVIDENCE_DELAYS.at(-1));
    return;
  }
  if (previous) {
    const receipt = await captureReceipt(state, previous, visits);
    if (receipt) return receipt;
  }
  const requestedAt = Date.now();
  const before = new Set(preexistingVisitIds(visits, requestedAt));
  const marker = state.visitMarkers[event.url];
  if (marker !== undefined) before.add(marker);
  for (const id of state.dirtyUrls[event.url]?.importedVisitIds ?? []) before.add(id);
  for (const pending of Object.values(state.pendingEvidence)) {
    if (pending.localReceipt) before.add(pending.localReceipt.visitId);
  }
  const pending = state.pendingEvidence[event.eventId] = {
    ...event,
    requestedAt,
    preVisitIds: [...before],
    preVisitIdsComplete: true,
    attempt: 1,
    deliveryAttempt: previous ? 2 : 1,
    dueAt: requestedAt + EVIDENCE_DELAYS[0],
  };
  await saveRuntime(state);
  if (queuedRemovals) {
    if (previous) state.pendingEvidence[event.eventId] = previous;
    else delete state.pendingEvidence[event.eventId];
    await saveRuntime(state);
    return;
  }
  try {
    await chrome.history.addUrl({ url: event.url });
  } catch {
  }
  if (state.agentCloudTracking && !queuedRemovals) {
    const after = await visitsForReceipt(event.url);
    if (queuedRemovals) return;
    if (after) {
      const receipt = await captureReceipt(state, pending, after);
      if (receipt) return receipt;
    }
  }
  scheduleExchange(pending.dueAt);
}

async function acknowledgeReceipts(state, receipts) {
  if (queuedRemovals) return false;
  const throughSequence = receipts.at(-1).sequence;
  const response = await sendNative({
    version: PROTOCOL_VERSION, operation: "ack", stream: "safariToBrowser",
    profileId: state.profileId, throughSequence,
    ...(state.agentCloudTracking ? { localReceipts: receipts } : {}),
  });
  const acknowledged = isReceipt(response, "ACKNOWLEDGED") && (response.throughSequence === throughSequence
    || (!state.agentCloudTracking && response.throughSequence === undefined));
  if (!acknowledged) {
    if (!isCancelled(response)) return false;
    if (receipts.length > 1) {
      for (const receipt of receipts) {
        if (!await acknowledgeReceipts(state, [receipt])) return false;
      }
      return true;
    }
  }
  for (const receipt of receipts) delete state.pendingEvidence[receipt.eventId];
  await saveRuntime(state);
  return true;
}

async function pullSafariPage(state) {
  if (queuedRemovals || Object.keys(state.pendingEvidence).length) return;
  const pull = {
    version: PROTOCOL_VERSION,
    operation: "pull",
    stream: "safariToBrowser",
    profileId: state.profileId,
    limit: MAX_PAGE_EVENTS,
  };
  let afterSequence = 0;
  let page = await sendNative({ ...pull, afterSequence });
  if (page?.type !== "page") return;
  const tracking = page.capabilities?.includes("cloud-delivery-v1") === true;
  if (state.agentCloudTracking !== tracking) {
    state.agentCloudTracking = tracking;
    await saveRuntime(state);
  }
  if (tracking && state.removalEvents?.length) {
    if (await reportRemovals(state)) scheduleExchange();
    return;
  }
  const receipts = [];
  let hasMorePages = page.hasMore;
  let more = !page.events?.length && hasMorePages;
  while (!queuedRemovals) {
    const event = page.events?.[0];
    if (!Number.isSafeInteger(event?.sequence) || event.sequence <= afterSequence
        || !isWebUrl(event.url) || Object.hasOwn(state.pendingEvidence, event.eventId)) break;
    const receipt = await writeSafariVisit(state, event);
    if (!receipt) {
      more = false;
      break;
    }
    receipts.push(receipt);
    afterSequence = receipt.sequence;
    more = page.events.length > 1 || hasMorePages;
    if (receipts.length === SAFARI_RECEIPT_LIMIT || page.events.length === 1 || queuedRemovals) break;
    try {
      page = await sendNative({ ...pull, afterSequence, confirmed: [], missing: [] });
    } catch {
      break;
    }
    if (page?.type !== "page" || !page.capabilities?.includes("cloud-delivery-v1")) break;
    hasMorePages ||= page.hasMore;
  }
  if (receipts.length && !await acknowledgeReceipts(state, receipts)) return;
  if (more && !queuedRemovals) scheduleExchange();
}

async function recoverEvidence(state, pending, now) {
  const eventId = pending.eventId;
  let outcome = "FINALIZED_UNCONFIRMED";
  if (pending.removed || pending.localReceipt) {
    if (!pending.removed) {
      pending.removed = true;
      await saveRuntime(state);
    }
    if (!state.agentCloudTracking) return acknowledgeReceipts(state, [pending]);
    outcome = "LOCAL_REMOVED";
  } else {
    const next = EVIDENCE_DELAYS.findIndex((delay, index) =>
      index >= pending.attempt && pending.requestedAt + delay > now);
    if (next >= 0) {
      pending.attempt = next + 1;
      pending.dueAt = pending.requestedAt + EVIDENCE_DELAYS[next];
      await saveRuntime(state);
      scheduleExchange(pending.dueAt);
      return;
    }
    if (pending.deliveryAttempt < 2) {
      const page = await sendNative({
        version: PROTOCOL_VERSION, operation: "pull", stream: "safariToBrowser",
        profileId: state.profileId, afterSequence: pending.sequence - 1, limit: 1,
      });
      if (queuedRemovals || page?.type !== "page" || !Array.isArray(page.events)) return;
      if (page.events.some(event => event.eventId === eventId
          && event.sequence === pending.sequence && event.url === pending.url)) {
        state.agentCloudTracking = page.capabilities?.includes("cloud-delivery-v1") === true;
        const receipt = await writeSafariVisit(state, pending);
        if (receipt) await acknowledgeReceipts(state, [receipt]);
      } else {
        delete state.pendingEvidence[eventId];
        await saveRuntime(state);
      }
      return;
    }
  }
  const response = await sendNative({
    version: PROTOCOL_VERSION, operation: "outcome", profileId: state.profileId, eventId, outcome,
  });
  if (isReceipt(response, "RECOVERY_RECORDED") || isCancelled(response)) {
    delete state.pendingEvidence[eventId];
    await saveRuntime(state);
  }
}

export async function verifyEvidence() {
  const state = await runtimeState();
  if (queuedRemovals || !await reportRemovals(state)) return;
  const entries = Object.values(state.pendingEvidence).sort((a, b) => a.sequence - b.sequence);
  const limit = state.agentCloudTracking ? SAFARI_RECEIPT_LIMIT : 1;
  const receipts = [];
  let blocked;
  let retryAt;
  const now = Date.now();
  for (const pending of entries.slice(0, limit)) {
    if (queuedRemovals) return;
    if (pending.removed) {
      blocked = pending;
      break;
    }
    if (!pending.localReceipt && pending.dueAt > now) {
      retryAt = pending.dueAt;
      break;
    }
    const visits = await visitsForReceipt(pending.url);
    if (queuedRemovals) return;
    if (!visits) {
      retryAt = Date.now() + EVIDENCE_DELAYS.at(-1);
      break;
    }
    const receipt = await captureReceipt(state, pending, visits);
    if (!receipt) {
      blocked = pending;
      break;
    }
    receipts.push(receipt);
  }
  if (receipts.length && !await acknowledgeReceipts(state, receipts)) return;
  if (queuedRemovals) return;
  if (retryAt !== undefined) {
    scheduleExchange(retryAt);
    return;
  }
  if (blocked) {
    await recoverEvidence(state, blocked, now);
    if (state.pendingEvidence[blocked.eventId]) return;
  }
  if (Object.keys(state.pendingEvidence).length) scheduleExchange();
}

function markPendingRemoved(state, details, urls, removedAt) {
  let changed = false;
  for (const pending of Object.values(state.pendingEvidence)) {
    if (pending.requestedAt <= removedAt && (details.allHistory || urls.has(pending.url))) {
      pending.removed = true;
      changed = true;
    }
  }
  return changed;
}

function removalUrlSize(url) {
  return encoder.encode(JSON.stringify(url)).length + 1;
}

async function recordRemoval(state, details, urls, removedAt) {
  state.removalEvents ??= [];
  markPendingRemoved(state, details, urls, removedAt);
  if (details.allHistory) {
    state.removalEvents = [{ all: true, urls: [], removedAt }];
    state.visitMarkers = {};
    state.dirtyUrls = {};
  } else {
    let batch = [];
    let bytes = REMOVAL_HEADER_BYTES;
    for (const url of urls) {
      if (!isWebUrl(url)) continue;
      const size = removalUrlSize(url);
      if (size + REMOVAL_HEADER_BYTES > NATIVE_PAGE_BYTES) continue;
      if (batch.length === 128 || bytes + size > NATIVE_PAGE_BYTES) {
        state.removalEvents.push({ all: false, urls: batch, removedAt });
        batch = [];
        bytes = REMOVAL_HEADER_BYTES;
      }
      batch.push(url);
      bytes += size;
    }
    if (batch.length) state.removalEvents.push({ all: false, urls: batch, removedAt });
    for (const url of urls) {
      delete state.visitMarkers[url];
      delete state.dirtyUrls[url];
    }
  }
  await saveRuntime(state);
}

async function reportRemovals(state, sync = true) {
  const removals = state.removalEvents;
  if (!removals?.length) return true;
  const uncollected = removals.filter(removal => !removal.collected);
  for (const removal of uncollected.slice(0, REMOVAL_BATCHES_PER_EXCHANGE)) {
    removal.urls = removal.urls.filter(url => REMOVAL_HEADER_BYTES + removalUrlSize(url) <= NATIVE_PAGE_BYTES);
    if (removal.all || removal.urls.length) {
      const response = await sendNative({
        version: PROTOCOL_VERSION, operation: "collectRemoval", profileId: state.profileId,
        allHistoryRemoved: removal.all, removedURLs: removal.urls, removedAt: removal.removedAt,
      });
      if (response?.state !== "removed") return false;
    }
    removal.collected = true;
    await saveRuntime(state);
  }
  const collectionComplete = uncollected.length <= REMOVAL_BATCHES_PER_EXCHANGE;
  if (!collectionComplete) scheduleExchange();
  if (state.agentCloudTracking === undefined && sync) return collectionComplete;

  for (const removal of removals.slice(0, REMOVAL_BATCHES_PER_EXCHANGE)) {
    if (!removal.collected) break;
    if (state.agentCloudTracking && (removal.all || removal.urls.length)) {
      let response;
      try {
        response = await sendNative({
          version: PROTOCOL_VERSION, operation: "cloudRemoval", profileId: state.profileId,
          allHistoryRemoved: removal.all, removedURLs: removal.urls, removedAt: removal.removedAt,
        });
      } catch (error) {
        if (sync) throw error;
      }
      if (!isReceipt(response, "REMOVAL_RECORDED")) return !sync && collectionComplete;
    }
    removals.shift();
    await saveRuntime(state);
  }
  if (removals.length) scheduleExchange();
  return sync ? !removals.length : collectionComplete;
}

async function collectionPolicy(state) {
  const policy = await sendNative({version: PROTOCOL_VERSION, operation: "collectionPolicy", profileId: state.profileId});
  if (!policy?.revision) {
    if (policy?.code === "PAIR_NOT_CONNECTED" && state.collect) {
      state.collect = false;
      await saveRuntime(state);
    }
    return null;
  }
  if (state.revision !== policy.revision) {
    const fresh = { profileId: state.profileId, revision: policy.revision, collect: policy.collect, dirtyUrls: {}, visitMarkers: {}, pendingEvidence: {} };
    await saveRuntime(fresh);
  } else if (state.collect !== policy.collect) {
    state.collect = policy.collect;
    await saveRuntime(state);
  }
  return policy;
}

let legacyChecked = false;
export async function exchange() {
  if (!legacyChecked) {
    await discardUnverifiableLegacyVisits(chrome.storage.local);
    legacyChecked = true;
  }
  const policy = await collectionPolicy(await runtimeState());
  if (!policy?.collect) return;
  const state = await runtimeState();
  if (!await reportRemovals(state, policy.sync)) return;
  await resolveDirtyVisits();
  if (policy.sync) {
    await verifyEvidence();
    await pullSafariPage(await runtimeState());
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url?.split("#")[0] !== chrome.runtime.getURL("extension/connect.html") || message.operation !== "connectPair") return;
  exclusively(async () => {
    const state = await runtimeState();
    return sendNative({ version: PROTOCOL_VERSION, operation: "connectPair", profileId: state.profileId, token: message.token });
  }).then(respond, () => respond({type:"error"}));
  return true;
});

chrome.history.onVisited.addListener(item => {
  if (!isWebUrl(item?.url)) return;
  queuedVisits.add(item);
  return exclusively(async () => {
    queuedVisits.delete(item);
    const state = await runtimeState();
    const previousDirty = state.dirtyUrls[item.url];
    const markedRevision = state.collect ? state.revision : undefined;
    if (state.collect) await markDirty(state, item);
    const policy = await collectionPolicy(state);
    if (policy?.collect) {
      if (markedRevision !== policy.revision) await markDirty(await runtimeState(), item);
      if (await resolveDirtyVisits() && policy.sync) scheduleExchange();
    } else if (markedRevision && !state.collect && (!policy || policy.revision === markedRevision)) {
      if (previousDirty === undefined) delete state.dirtyUrls[item.url];
      else state.dirtyUrls[item.url] = previousDirty;
      await saveRuntime(state);
    }
  }).catch(console.error);
});
chrome.history.onVisitRemoved.addListener((details) => {
  const removedAt = Date.now();
  queuedRemovals++;
  return exclusively(async () => {
    let state = await runtimeState();
    const urls = new Set(details.urls ?? []);
    if (!state.collect) {
      if (markPendingRemoved(state, details, urls, removedAt)) await saveRuntime(state);
      if (!(await collectionPolicy(state))?.collect) return;
      state = await runtimeState();
    }
    await recordRemoval(state, details, urls, removedAt);
    scheduleExchange();
  }).finally(() => { queuedRemovals--; }).catch(console.error);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RESOLVE_ALARM || alarm.name === EXCHANGE_ALARM) {
    exclusively(exchange).catch(console.error);
  }
});

chrome.runtime.onInstalled.addListener(() => exclusively(exchange).catch(console.error));
chrome.runtime.onStartup.addListener(() => exclusively(exchange).catch(console.error));

for (const [name, periodInMinutes] of [[RESOLVE_ALARM, 0.5], [EXCHANGE_ALARM, 1]]) {
  chrome.alarms.get(name).then(alarm => {
    if (!alarm) return chrome.alarms.create(name, { periodInMinutes });
  }).catch(console.error);
}
chrome.storage.local.get(RUNTIME_KEY).then(stored => {
  for (const pending of Object.values(stored[RUNTIME_KEY]?.pendingEvidence ?? {})) {
    scheduleExchange(pending.removed || pending.localReceipt ? Date.now() : pending.dueAt);
  }
}).catch(console.error);
