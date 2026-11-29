import type { ArtifactRecord, HandoffEnvelope, VerificationCheckItem } from "../core/types.ts";

const normScopeItem = (s: string): string => s.trim().toLowerCase().replace(/[\s:：,，;；]+/g, " ");
const normCheckId = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, " ");
const normArtPath = (p?: string): string => (p ? p.trim().replace(/^\.\//, "") : "");
const checkCompositeKey = (id: string, artifactPath?: string): string => {
  const nId = normCheckId(id), nPath = normArtPath(artifactPath);
  return nPath ? `${nId}::${nPath}` : nId;
};

export interface LiveArtifactState {
  path: string;
  expectedSha256: string;
  currentSha256: string | null;
  integrity: "unchanged" | "modified" | "missing";
}

export interface AggregatedVerificationLedger {
  checked: string[];
  pending: string[];
  checks: VerificationCheckItem[];
  openChecks: VerificationCheckItem[];
  failedChecks: VerificationCheckItem[];
  sourceArtifacts: ArtifactRecord[];
  inspectedArtifacts: ArtifactRecord[];
  trackedArtifacts: ArtifactRecord[];
  checkInputDeps?: Record<string, string[]>;
}

export function formatOpenCheckLabel(item: VerificationCheckItem): string {
  const base = item.label && item.label !== item.id ? `${item.id}: ${item.label}` : item.id;
  const art = item.artifactPath ? ` [${item.artifactPath}${item.artifactSha256 ? `#${item.artifactSha256.slice(0, 8)}` : ""}]` : "";
  const statusTag = item.status === "failed" ? " (failed)" : "";
  const detail = item.detail ? ` — ${item.detail}` : "";
  return `${base}${art}${statusTag}${detail}`;
}

export function aggregatePendingVerification(
  envelopes: readonly (HandoffEnvelope | null | undefined)[],
  options?: { inheritedChecks?: readonly VerificationCheckItem[] },
): AggregatedVerificationLedger {
  const checksByKey = new Map<string, VerificationCheckItem>();
  const legacyCheckedMap = new Map<string, string>();
  const legacyPendingMap = new Map<string, string>();
  const deliverablesByPath = new Map<string, ArtifactRecord>();
  const inspectedByPath = new Map<string, ArtifactRecord>();
  const latestShaByPath = new Map<string, string>();
  const checkInputDepsByKey = new Map<string, Set<string>>();

  const findExistingCheckKey = (id: string, explicitPath?: string): string => {
    const nId = normCheckId(id), nPath = normArtPath(explicitPath);
    if (nPath) {
      const exact = checkCompositeKey(id, nPath);
      if (checksByKey.has(exact)) return exact;
      // Only migrate a legacy unpathed entry with the same ID if no other pathed entry exists for this ID.
      const unpathed = checksByKey.get(nId);
      const hasOtherPathed = [...checksByKey.entries()].some(([k, v]) => k !== nId && normCheckId(v.id) === nId);
      if (unpathed && !unpathed.artifactPath && !hasOtherPathed) {
        checksByKey.delete(nId);
        checksByKey.set(exact, { ...unpathed, artifactPath: nPath });
      }
      return exact;
    }
    const matches = [...checksByKey.entries()].filter(([, v]) => normCheckId(v.id) === nId);
    return matches.length === 1 ? matches[0]![0] : nId;
  };

  for (const seed of options?.inheritedChecks ?? []) {
    const id = seed.id.trim();
    if (!id) continue;
    const artPath = normArtPath(seed.artifactPath) || undefined;
    const key = checkCompositeKey(id, artPath);
    checksByKey.set(key, { ...seed, id, ...(artPath ? { artifactPath: artPath } : {}) });
    if (artPath && seed.artifactSha256) latestShaByPath.set(artPath, seed.artifactSha256);
  }

  for (const env of envelopes) {
    if (!env) continue;
    for (const rawDel of env.deletedFiles ?? []) {
      const delPath = normArtPath(rawDel);
      if (!delPath) continue;
      deliverablesByPath.delete(delPath);
      inspectedByPath.delete(delPath);
      latestShaByPath.delete(delPath);
      for (const [k, item] of checksByKey.entries()) {
        if (normArtPath(item.artifactPath) === delPath) {
          const next: VerificationCheckItem = {
            id: item.id,
            ...(item.label ? { label: item.label } : {}),
            status: "pending",
            artifactPath: item.artifactPath,
            detail: "stale: artifact deleted",
          };
          checksByKey.set(k, next);
        }
      }
    }
    const updatedPathsThisStage = new Map<string, { prevSha?: string; nextSha: string }>();
    for (const art of env.artifacts ?? []) {
      const artPath = normArtPath(art.path);
      const prevSha = latestShaByPath.get(artPath);
      if (art.role !== "inspected") {
        deliverablesByPath.set(artPath, { ...art, path: artPath });
        if (prevSha && prevSha !== art.sha256) updatedPathsThisStage.set(artPath, { prevSha, nextSha: art.sha256 });
        latestShaByPath.set(artPath, art.sha256);
      } else {
        inspectedByPath.set(artPath, { ...art, path: artPath });
        if (prevSha && prevSha !== art.sha256) updatedPathsThisStage.set(artPath, { prevSha, nextSha: art.sha256 });
        latestShaByPath.set(artPath, art.sha256);
      }
    }

    // Reopen previously passed checks bound to any artifact whose SHA-256 changed in this stage.
    for (const [changedPath, { prevSha, nextSha }] of updatedPathsThisStage.entries()) {
      for (const [k, item] of checksByKey.entries()) {
        if (item.status === "passed" && normArtPath(item.artifactPath) === changedPath && item.artifactSha256 && item.artifactSha256 !== nextSha) {
          checksByKey.set(k, {
            ...item,
            status: "pending",
            artifactSha256: nextSha,
            detail: `stale: artifact updated (${prevSha?.slice(0, 8) ?? "?"} -> ${nextSha.slice(0, 8)})`,
          });
        }
      }
    }

    const scope = env.verificationScope;
    if (!scope) continue;
    const envInspected = (env.artifacts ?? []).filter((a) => a.role === "inspected").map((a) => normArtPath(a.path)).filter(Boolean);

    // 1) Structured artifact- and version-bound checks (composite key: checkId + artifactPath).
    for (const rawCheck of scope.checks ?? []) {
      const id = rawCheck.id.trim();
      if (!id) continue;
      const explicitPath = normArtPath(rawCheck.artifactPath) || undefined;
      const key = findExistingCheckKey(id, explicitPath);
      if (envInspected.length > 0) {
        const deps = checkInputDepsByKey.get(key) ?? new Set<string>();
        for (const p of envInspected) deps.add(p);
        checkInputDepsByKey.set(key, deps);
      }
      const prev = checksByKey.get(key);
      const artPath = explicitPath || (prev?.artifactPath ? normArtPath(prev.artifactPath) : undefined);
      const liveSha = artPath ? latestShaByPath.get(artPath) : undefined;
      const effSha = rawCheck.artifactSha256?.trim() || liveSha || prev?.artifactSha256;
      const isStalePass = Boolean(rawCheck.status === "passed" && artPath && liveSha && effSha && effSha !== liveSha);
      const isMissingTargetPass = Boolean(rawCheck.status === "passed" && artPath && !liveSha && !rawCheck.artifactSha256?.trim());
      const nextStatus = isStalePass || isMissingTargetPass ? "pending" : rawCheck.status;
      const nextDetail = isStalePass
        ? `stale: receipt sha ${effSha!.slice(0, 8)} != current ${liveSha!.slice(0, 8)}`
        : isMissingTargetPass
          ? "stale: artifact missing or unverified"
          : rawCheck.detail?.trim() || undefined;
      const nextItem: VerificationCheckItem = {
        id: prev?.id ?? id,
        ...(rawCheck.label?.trim() ? { label: rawCheck.label.trim() } : prev?.label ? { label: prev.label } : {}),
        status: nextStatus,
        ...(artPath ? { artifactPath: artPath } : {}),
        ...(isMissingTargetPass ? {} : effSha ? { artifactSha256: isStalePass ? liveSha : effSha } : {}),
        ...(rawCheck.evidenceRef?.trim() ? { evidenceRef: rawCheck.evidenceRef.trim() } : {}),
        ...(nextDetail ? { detail: nextDetail } : {}),
      };
      checksByKey.set(key, nextItem);
      if (nextItem.status === "passed") {
        const hasOtherOpenSameId = [...checksByKey.values()].some((c) => normCheckId(c.id) === normCheckId(id) && c.status !== "passed");
        if (!hasOtherOpenSameId) {
          legacyPendingMap.delete(normScopeItem(id));
          if (nextItem.label) legacyPendingMap.delete(normScopeItem(nextItem.label));
        }
      }
    }

    // 2) Legacy string verificationScope: closes legacy unstructured pending entries AND non-stale legacy seeds,
    //    but NEVER closes structured checks or checks reopened by artifact drift/deletion.
    for (const raw of scope.checked ?? []) {
      const item = raw.trim();
      if (!item) continue;
      const key = normScopeItem(item);
      if (!legacyCheckedMap.has(key)) legacyCheckedMap.set(key, item);
      legacyPendingMap.delete(key);
      for (const [ck, existing] of checksByKey.entries()) {
        if (
          existing.source === "legacy"
          && existing.status === "pending"
          && !existing.detail?.startsWith("stale:")
          && normCheckId(existing.id) === normCheckId(item)
        ) {
          checksByKey.set(ck, { ...existing, status: "passed", detail: undefined });
        }
      }
    }
    for (const raw of [...(scope.unchecked ?? []), ...(scope.environmentGaps ?? [])]) {
      const item = raw.trim();
      if (!item) continue;
      const key = normScopeItem(item);
      const hasStructuredMatch = [...checksByKey.values()].some((c) => normCheckId(c.id) === normCheckId(item));
      if (!hasStructuredMatch && !legacyPendingMap.has(key)) legacyPendingMap.set(key, item);
    }
  }

  const allChecks = [...checksByKey.values()];
  const openChecks = allChecks.filter((c) => c.status !== "passed");
  const failedChecks = allChecks.filter((c) => c.status === "failed");
  const checkedList = [
    ...allChecks.filter((c) => c.status === "passed").map((c) => (c.label && c.label !== c.id ? `${c.id}: ${c.label}` : c.id)),
    ...legacyCheckedMap.values(),
  ];
  const pendingList = [
    ...openChecks.map(formatOpenCheckLabel),
    ...legacyPendingMap.values(),
  ];
  const mergedDeliverables = [...deliverablesByPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const mergedInspected = [...inspectedByPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const trackedMap = new Map<string, ArtifactRecord>();
  for (const a of mergedInspected) trackedMap.set(a.path, a);
  for (const a of mergedDeliverables) trackedMap.set(a.path, a);
  const checkInputDeps: Record<string, string[]> = {};
  for (const [k, s] of checkInputDepsByKey.entries()) if (s.size > 0) checkInputDeps[k] = [...s].sort();
  return {
    checked: [...new Set(checkedList)],
    pending: [...new Set(pendingList)],
    checks: allChecks,
    openChecks,
    failedChecks,
    sourceArtifacts: mergedDeliverables.length > 0 ? mergedDeliverables : mergedInspected,
    inspectedArtifacts: mergedInspected,
    trackedArtifacts: [...trackedMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
    ...(Object.keys(checkInputDeps).length > 0 ? { checkInputDeps } : {}),
  };
}

export function buildInheritedCheckSeeds(
  ledger: AggregatedVerificationLedger,
  liveArtifacts?: readonly LiveArtifactState[],
): VerificationCheckItem[] {
  const byKey = new Map<string, VerificationCheckItem>();
  const liveByPath = new Map((liveArtifacts ?? []).map((a) => [normArtPath(a.path), a]));
  const defaultArt = ledger.sourceArtifacts.length === 1 ? ledger.sourceArtifacts[0] : undefined;
  const inspectedPaths = ledger.inspectedArtifacts.map((a) => normArtPath(a.path));
  for (const c of ledger.checks) {
    const artPath = normArtPath(c.artifactPath ?? defaultArt?.path) || undefined;
    const live = artPath ? liveByPath.get(artPath) : undefined;
    const ownDrifted = Boolean(live && (live.integrity !== "unchanged" || (live.currentSha256 && c.artifactSha256 && live.currentSha256 !== c.artifactSha256)));
    const key = checkCompositeKey(c.id, artPath);
    const depPaths = ledger.checkInputDeps?.[key] ?? (artPath ? [] : inspectedPaths);
    const driftedDep = depPaths.map((p) => liveByPath.get(p)).find((l) => l && l.integrity !== "unchanged");
    if (c.status === "passed") {
      if ((ownDrifted && live) || driftedDep) {
        const refLive = ownDrifted && live ? live : driftedDep!;
        const prevShort = ((ownDrifted ? c.artifactSha256 : undefined) ?? refLive.expectedSha256).slice(0, 8);
        const detail = refLive.integrity === "missing"
          ? `stale: ${ownDrifted ? "artifact" : `input "${refLive.path}"`} missing on disk`
          : `stale: ${ownDrifted ? "artifact" : `input "${refLive.path}"`} changed between sessions (${prevShort} -> ${refLive.currentSha256!.slice(0, 8)})`;
        byKey.set(key, {
          id: c.id, ...(c.label ? { label: c.label } : {}), status: "pending",
          ...(artPath ? { artifactPath: artPath } : {}),
          ...(live?.currentSha256 ? { artifactSha256: live.currentSha256 } : {}),
          detail,
        });
      } else {
        byKey.set(key, { ...c, ...(artPath ? { artifactPath: artPath } : {}) });
      }
      continue;
    }
    const nextOpen: VerificationCheckItem = { ...c, ...(artPath ? { artifactPath: artPath } : {}) };
    if (live?.integrity === "modified" && live.currentSha256) nextOpen.artifactSha256 = live.currentSha256;
    else if (live?.integrity === "missing") {
      delete nextOpen.artifactSha256;
      nextOpen.detail = nextOpen.detail ? `${nextOpen.detail}; artifact missing on disk` : "stale: artifact missing on disk";
    }
    byKey.set(key, nextOpen);
  }
  if (ledger.checks.length === 0 && ledger.checked.length > 0 && liveArtifacts?.some((a) => a.integrity !== "unchanged")) {
    const driftedList = liveArtifacts.filter((a) => a.integrity !== "unchanged").map((a) => a.path).join(", ");
    for (const label of ledger.checked) {
      const key = checkCompositeKey(label, defaultArt?.path);
      if (!byKey.has(key)) byKey.set(key, { id: label, status: "pending", source: "structured", ...(defaultArt?.path ? { artifactPath: normArtPath(defaultArt.path) } : {}), detail: `stale: artifact changed (${driftedList})` });
    }
  }
  for (const label of ledger.pending) {
    const alreadyCovered = ledger.openChecks.some((c) => formatOpenCheckLabel(c) === label);
    if (alreadyCovered) continue;
    const artPath = defaultArt?.path ? normArtPath(defaultArt.path) : undefined;
    const key = checkCompositeKey(label, artPath);
    if (!byKey.has(key)) {
      const live = artPath ? liveByPath.get(artPath) : undefined;
      const sha = live?.integrity === "modified" ? (live.currentSha256 ?? defaultArt?.sha256) : live?.integrity === "missing" ? undefined : defaultArt?.sha256;
      const drifted = Boolean(live && live.integrity !== "unchanged");
      byKey.set(key, {
        id: label,
        status: "pending",
        source: drifted ? "structured" : "legacy",
        ...(artPath ? { artifactPath: artPath } : {}),
        ...(sha ? { artifactSha256: sha } : {}),
        ...(drifted ? { detail: live?.integrity === "missing" ? "stale: artifact missing on disk" : `stale: artifact changed between sessions` } : {}),
      });
    }
  }
  return [...byKey.values()];
}
