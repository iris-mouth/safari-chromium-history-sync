export function visitSort(a, b) {
  if (b.visitTime !== a.visitTime) return b.visitTime - a.visitTime;
  return String(b.visitId).localeCompare(String(a.visitId), undefined, { numeric: true });
}

const LEGACY_PRE_VISIT_LIMIT = 64;

export function orderedRecentVisits(visits) {
  return [...visits].sort(visitSort).slice(0, LEGACY_PRE_VISIT_LIMIT);
}

export function dirtyVisitDetails(item, detectedAt = Date.now(), previous) {
  const dirty = { ...previous, detectedAt: previous?.detectedAt ?? detectedAt };
  const title = typeof item?.title === "string" ? item.title.trim().slice(0, 4096) : "";
  if (title) dirty.title = title;
  if (Number.isFinite(item?.lastVisitTime)) {
    dirty.firstVisitTime = Math.min(previous?.firstVisitTime ?? item.lastVisitTime, item.lastVisitTime);
    dirty.lastVisitTime = Math.max(previous?.lastVisitTime ?? item.lastVisitTime, item.lastVisitTime);
  }
  return dirty;
}

export function unseenVisitsAfterMarker(visits, marker, firstVisitTime) {
  const markerIndex = visits.findIndex((visit) => String(visit.visitId) === String(marker));
  if (markerIndex >= 0) return visits.slice(0, markerIndex);
  if (Number.isFinite(firstVisitTime)) return visits.filter(visit => visit.visitTime >= firstVisitTime);
  return visits.slice(0, 1);
}

export function hasPendingImport(pendingEvidence, url) {
  return Object.values(pendingEvidence).some((pending) => pending.url === url);
}

const EVIDENCE_CLOCK_TOLERANCE_MS = 1_000;

export function preexistingVisitIds(visits, requestedAt) {
  return visits.filter(visit => visit.visitTime >= requestedAt - EVIDENCE_CLOCK_TOLERANCE_MS)
    .map(visit => String(visit.visitId));
}

export function importedVisitEvidence(visits, pending) {
  const before = new Set(pending.preVisitIds);
  let candidates = visits.filter((visit) =>
    visit.isLocal !== false && !before.has(String(visit.visitId))
      && visit.visitTime >= pending.requestedAt - EVIDENCE_CLOCK_TOLERANCE_MS);
  if (!pending.preVisitIdsComplete && before.size === LEGACY_PRE_VISIT_LIMIT) {
    // Earlier workers saved only the 64 newest IDs before writing.
    const oldest = orderedRecentVisits(visits.filter(visit => before.has(String(visit.visitId)))).at(-1);
    candidates = candidates.filter(visit => oldest ? visitSort(visit, oldest) < 0
      : visit.visitTime > pending.requestedAt);
  }
  return candidates.sort((a, b) => -visitSort(a, b))[0] ?? null;
}

export function hasVisitNewerThan(visits, evidence) {
  return visits.some((visit) => visitSort(visit, evidence) < 0);
}
