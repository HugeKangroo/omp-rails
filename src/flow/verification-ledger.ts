import type { ArtifactRecord, HandoffEnvelope, VerificationCheckItem } from "../core/types.ts";

const normScopeItem = (s: string): string => s.trim().toLowerCase().replace(/[\s:：,，;；]+/g, " ");
const normCheckId = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, " ");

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
  const checksById = new Map<string, VerificationCheckItem>();
  const legacyCheckedMap = new Map<string, string>();
  const legacyPendingMap = new Map<string, string>();
  const deliverablesByPath = new Map<string, ArtifactRecord>();
  const inspectedByPath = new Map<string, ArtifactRecord>();
  const latestShaByPath = new Map<string, string>();

  for (const seed of options?.inheritedChecks ?? []) {
    const id = seed.id.trim();
    if (!id) continue;
    const key = normCheckId(id);
    checksById.set(key, { ...seed, id });
    if (seed.artifactPath && seed.artifactSha256) latestShaByPath.set(seed.artifactPath, seed.artifactSha256);
  }

  for (const env of envelopes) {
    if (!env) continue;
    for (const delPath of env.deletedFiles ?? []) {
      deliverablesByPath.delete(delPath);
      latestShaByPath.delete(delPath);
    }
    const updatedPathsThisStage = new Map<string, { prevSha?: string; nextSha: string }>();
    for (const art of env.artifacts ?? []) {
      const prevSha = latestShaByPath.get(art.path);
      if (art.role !== "inspected") {
        deliverablesByPath.set(art.path, art);
        if (prevSha && prevSha !== art.sha256) updatedPathsThisStage.set(art.path, { prevSha, nextSha: art.sha256 });
        latestShaByPath.set(art.path, art.sha256);
      } else {
        inspectedByPath.set(art.path, art);
        if (prevSha && prevSha !== art.sha256) updatedPathsThisStage.set(art.path, { prevSha, nextSha: art.sha256 });
        latestShaByPath.set(art.path, art.sha256);
      }
    }

    // Reopen previously passed checks bound to any artifact whose SHA-256 changed in this stage!
    for (const [changedPath, { prevSha, nextSha }] of updatedPathsThisStage.entries()) {
      for (const [k, item] of checksById.entries()) {
        if (item.status === "passed" && item.artifactPath === changedPath && item.artifactSha256 && item.artifactSha256 !== nextSha) {
          checksById.set(k, {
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

    // 1) Structured version-bound checks (exact ID match ONLY; never substring!)
    for (const rawCheck of scope.checks ?? []) {
      const id = rawCheck.id.trim();
      if (!id) continue;
      const key = normCheckId(id);
      const prev = checksById.get(key);
      const artPath = rawCheck.artifactPath?.trim() || prev?.artifactPath;
      const liveSha = artPath ? latestShaByPath.get(artPath) : undefined;
      const effSha = rawCheck.artifactSha256?.trim() || liveSha || prev?.artifactSha256;
      const isStalePass = Boolean(rawCheck.status === "passed" && artPath && liveSha && effSha && effSha !== liveSha);
      const nextItem: VerificationCheckItem = {
        id: prev?.id ?? id,
        ...(rawCheck.label?.trim() ? { label: rawCheck.label.trim() } : prev?.label ? { label: prev.label } : {}),
        status: isStalePass ? "pending" : rawCheck.status,
        ...(artPath ? { artifactPath: artPath } : {}),
        ...(effSha ? { artifactSha256: isStalePass ? liveSha : effSha } : {}),
        ...(rawCheck.evidenceRef?.trim() ? { evidenceRef: rawCheck.evidenceRef.trim() } : {}),
        ...(isStalePass
          ? { detail: `stale: receipt sha ${effSha!.slice(0, 8)} != current ${liveSha!.slice(0, 8)}` }
          : rawCheck.detail?.trim() ? { detail: rawCheck.detail.trim() } : {}),
      };
      checksById.set(key, nextItem);
      // If a structured check explicitly passes by exact ID, also close any matching legacy pending key with the exact same ID.
      if (nextItem.status === "passed") {
        legacyPendingMap.delete(normScopeItem(id));
        if (nextItem.label) legacyPendingMap.delete(normScopeItem(nextItem.label));
      }
    }

    // 2) Legacy string verificationScope (exact normalized match ONLY — NO substring closing!)
    for (const raw of scope.checked ?? []) {
      const item = raw.trim();
      if (!item) continue;
      const key = normScopeItem(item);
      if (!legacyCheckedMap.has(key)) legacyCheckedMap.set(key, item);
      legacyPendingMap.delete(key);
      const exactCheck = checksById.get(normCheckId(item));
      if (exactCheck && exactCheck.status === "pending") {
        checksById.set(normCheckId(item), { ...exactCheck, status: "passed", detail: undefined });
      }
    }
    for (const raw of [...(scope.unchecked ?? []), ...(scope.environmentGaps ?? [])]) {
      const item = raw.trim();
      if (!item) continue;
      const key = normScopeItem(item);
      if (!checksById.has(normCheckId(item)) && !legacyPendingMap.has(key)) legacyPendingMap.set(key, item);
    }
  }

  const allChecks = [...checksById.values()];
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
  return {
    checked: [...new Set(checkedList)],
    pending: [...new Set(pendingList)],
    checks: allChecks,
    openChecks,
    failedChecks,
    sourceArtifacts: mergedDeliverables.length > 0 ? mergedDeliverables : mergedInspected,
  };
}

export function buildInheritedCheckSeeds(
  ledger: AggregatedVerificationLedger,
  liveArtifacts?: readonly LiveArtifactState[],
): VerificationCheckItem[] {
  const byId = new Map<string, VerificationCheckItem>();
  const liveByPath = new Map((liveArtifacts ?? []).map((a) => [a.path, a]));
  const defaultArt = ledger.sourceArtifacts.length === 1 ? ledger.sourceArtifacts[0] : undefined;
  for (const c of ledger.checks) {
    const artPath = c.artifactPath ?? defaultArt?.path;
    const live = artPath ? liveByPath.get(artPath) : undefined;
    const drifted = Boolean(live && (live.integrity !== "unchanged" || (live.currentSha256 && c.artifactSha256 && live.currentSha256 !== c.artifactSha256)));
    if (c.status === "passed") {
      if (drifted && live) {
        const prevShort = (c.artifactSha256 ?? live.expectedSha256).slice(0, 8);
        const detail = live.integrity === "missing"
          ? "stale: artifact missing on disk"
          : `stale: artifact changed between sessions (${prevShort} -> ${live.currentSha256!.slice(0, 8)})`;
        byId.set(normCheckId(c.id), {
          id: c.id,
          ...(c.label ? { label: c.label } : {}),
          status: "pending",
          ...(artPath ? { artifactPath: artPath } : {}),
          ...(live.currentSha256 ? { artifactSha256: live.currentSha256 } : {}),
          detail,
        });
      } else {
        byId.set(normCheckId(c.id), { ...c, ...(artPath ? { artifactPath: artPath } : {}) });
      }
      continue;
    }
    const nextOpen: VerificationCheckItem = { ...c, ...(artPath ? { artifactPath: artPath } : {}) };
    if (live?.integrity === "modified" && live.currentSha256) nextOpen.artifactSha256 = live.currentSha256;
    else if (live?.integrity === "missing") {
      delete nextOpen.artifactSha256;
      nextOpen.detail = nextOpen.detail ? `${nextOpen.detail}; artifact missing on disk` : "stale: artifact missing on disk";
    }
    byId.set(normCheckId(c.id), nextOpen);
  }
  for (const label of ledger.pending) {
    const alreadyCovered = ledger.openChecks.some((c) => formatOpenCheckLabel(c) === label);
    if (alreadyCovered) continue;
    const key = normCheckId(label);
    if (!byId.has(key)) {
      const live = defaultArt ? liveByPath.get(defaultArt.path) : undefined;
      const sha = live?.integrity === "modified" ? (live.currentSha256 ?? defaultArt?.sha256) : live?.integrity === "missing" ? undefined : defaultArt?.sha256;
      byId.set(key, {
        id: label,
        status: "pending",
        ...(defaultArt ? { artifactPath: defaultArt.path } : {}),
        ...(sha ? { artifactSha256: sha } : {}),
      });
    }
  }
  return [...byId.values()];
}
