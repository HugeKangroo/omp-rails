import path from "node:path";
import { hashFileExactSync } from "../core/fs.ts";
import type { ArtifactRecord, HandoffEnvelope, VerificationCheckItem } from "../core/types.ts";

const normScopeItem = (s: string): string => s.trim().toLowerCase().replace(/[\s:：,，;；]+/g, " ");
const normCheckId = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, " ");
const normArtPath = (p?: string): string => (p ? p.trim().replace(/^\.\//, "") : "");
const checkCompositeKey = (id: string, artifactPath?: string): string => {
  const nId = normCheckId(id), nPath = normArtPath(artifactPath);
  return nPath ? `${nId}::${nPath}` : nId;
};

export interface LiveArtifactState { path: string; expectedSha256: string; currentSha256: string | null; integrity: "unchanged" | "modified" | "missing"; }
export interface AggregatedVerificationLedger {
  checked: string[]; pending: string[]; checks: VerificationCheckItem[]; openChecks: VerificationCheckItem[];
  failedChecks: VerificationCheckItem[]; sourceArtifacts: ArtifactRecord[]; inspectedArtifacts: ArtifactRecord[];
  trackedArtifacts: ArtifactRecord[]; checkInputDeps?: Record<string, string[]>;
}

export function formatOpenCheckLabel(item: VerificationCheckItem): string {
  const base = item.label && item.label !== item.id ? `${item.id}: ${item.label}` : item.id;
  const art = item.artifactPath ? ` [${item.artifactPath}${item.artifactSha256 ? `#${item.artifactSha256.slice(0, 8)}` : ""}]` : "";
  const statusTag = item.status === "failed" ? " (failed)" : "";
  const detail = item.detail ? ` — ${item.detail}` : "";
  return `${base}${art}${statusTag}${detail}`;
}

export function filterActiveRevisionEnvelopes(
  envelopes: readonly HandoffEnvelope[],
  targetRev?: number,
  reusedHandoffIds?: ReadonlySet<string>,
): HandoffEnvelope[] {
  const maxRev = targetRev ?? Math.max(0, ...envelopes.map((e) => e.mandateRev ?? 0));
  if (maxRev <= 1) return [...envelopes];
  const activeIds = new Set<string>();
  for (const e of envelopes) {
    if ((e.mandateRev ?? maxRev) >= maxRev || reusedHandoffIds?.has(e.id)) activeIds.add(e.id);
  }
  return activeIds.size > 0 ? envelopes.filter((e) => activeIds.has(e.id)) : [...envelopes];
}

const checkObsTag = (c: { scenario?: string; verifierId?: string }): string =>
  normCheckId(c.scenario?.trim() || c.verifierId?.trim() || "");

export function aggregatePendingVerification(
  envelopes: readonly (HandoffEnvelope | null | undefined)[],
  options?: { inheritedChecks?: readonly VerificationCheckItem[]; cwd?: string },
): AggregatedVerificationLedger {
  const checksByKey = new Map<string, VerificationCheckItem>();
  const inheritedKeys = new Set<string>();
  const legacyCheckedMap = new Map<string, string>();
  const legacyPendingMap = new Map<string, string>();
  const deliverablesByPath = new Map<string, ArtifactRecord>();
  const inspectedByPath = new Map<string, ArtifactRecord>();
  const latestShaByPath = new Map<string, string>();
  const checkInputDepsByKey = new Map<string, Set<string>>();
  const checkInputShaByKey = new Map<string, Map<string, string>>();

  const recordInputDigests = (key: string, artPath: string | undefined, digests: Record<string, string | undefined>): void => {
    const deps = checkInputDepsByKey.get(key) ?? new Set<string>();
    const shas = checkInputShaByKey.get(key) ?? new Map<string, string>();
    for (const [rawP, sha] of Object.entries(digests)) {
      const p = normArtPath(rawP);
      if (!p || p === artPath) continue;
      deps.add(p);
      if (sha) shas.set(p, sha);
    }
    if (deps.size > 0) checkInputDepsByKey.set(key, deps);
    if (shas.size > 0) checkInputShaByKey.set(key, shas);
  };

  const rekeySlot = (oldKey: string, newKey: string, updated?: VerificationCheckItem): void => {
    const cur = updated ?? checksByKey.get(oldKey);
    if (!cur) return;
    if (oldKey !== newKey) {
      checksByKey.delete(oldKey);
      const deps = checkInputDepsByKey.get(oldKey);
      if (deps) { checkInputDepsByKey.delete(oldKey); checkInputDepsByKey.set(newKey, deps); }
      const shas = checkInputShaByKey.get(oldKey);
      if (shas) { checkInputShaByKey.delete(oldKey); checkInputShaByKey.set(newKey, shas); }
      if (inheritedKeys.delete(oldKey)) inheritedKeys.add(newKey);
    }
    checksByKey.set(newKey, cur);
  };

  const seedCounts = new Map<string, number>();
  for (const seed of options?.inheritedChecks ?? []) {
    const id = seed.id.trim();
    if (!id) continue;
    const bKey = checkCompositeKey(id, normArtPath(seed.artifactPath) || undefined);
    seedCounts.set(bKey, (seedCounts.get(bKey) ?? 0) + 1);
  }
  for (const seed of options?.inheritedChecks ?? []) {
    const id = seed.id.trim();
    if (!id) continue;
    const artPath = normArtPath(seed.artifactPath) || undefined;
    const baseKey = checkCompositeKey(id, artPath);
    const tag = checkObsTag(seed);
    const key = (seedCounts.get(baseKey) ?? 0) > 1 && tag ? `${baseKey}@${tag}` : baseKey;
    checksByKey.set(key, { ...seed, id, ...(artPath ? { artifactPath: artPath } : {}) });
    inheritedKeys.add(key);
    if (artPath && seed.artifactSha256) latestShaByPath.set(artPath, seed.artifactSha256);
    if (seed.inputDigests) {
      recordInputDigests(key, artPath, seed.inputDigests);
      for (const [rawP, sha] of Object.entries(seed.inputDigests)) {
        const p = normArtPath(rawP);
        if (p && sha && !latestShaByPath.has(p)) latestShaByPath.set(p, sha);
      }
    }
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
          checksByKey.set(k, {
            id: item.id, ...(item.label ? { label: item.label } : {}),
            status: "pending", artifactPath: item.artifactPath,
            ...(item.verifierId ? { verifierId: item.verifierId } : {}),
            ...(item.scenario ? { scenario: item.scenario } : {}),
            ...(item.inputDigests ? { inputDigests: item.inputDigests } : {}),
            detail: "stale: artifact deleted",
          });
        } else if (item.status === "passed" && (checkInputDepsByKey.get(k)?.has(delPath) || (item.inputDigests && delPath in item.inputDigests))) {
          checksByKey.set(k, { ...item, status: "pending", detail: `stale: input "${delPath}" deleted` });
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

    // Reopen previously verified checks when either their target artifact OR any tracked input dependency changed.
    for (const [changedPath, { prevSha, nextSha }] of updatedPathsThisStage.entries()) {
      for (const [k, item] of checksByKey.entries()) {
        if (normArtPath(item.artifactPath) === changedPath && item.artifactSha256 && item.artifactSha256 !== nextSha) {
          if (item.status === "passed" || item.status === "failed") {
            checksByKey.set(k, {
              ...item,
              status: "pending",
              artifactSha256: nextSha,
              detail: item.status === "failed"
                ? `stale: artifact updated after failed check (${prevSha?.slice(0, 8) ?? "?"} -> ${nextSha.slice(0, 8)})`
                : `stale: artifact updated (${prevSha?.slice(0, 8) ?? "?"} -> ${nextSha.slice(0, 8)})`,
            });
          }
          continue;
        }
        if (item.status === "passed") {
          const hasDep = checkInputDepsByKey.get(k)?.has(changedPath) || Boolean(item.inputDigests && changedPath in item.inputDigests);
          if (hasDep) {
            const expSha = checkInputShaByKey.get(k)?.get(changedPath) ?? item.inputDigests?.[changedPath] ?? prevSha;
            if (!expSha || expSha !== nextSha) {
              checksByKey.set(k, {
                ...item,
                status: "pending",
                detail: `stale: input "${changedPath}" updated (${(expSha ?? prevSha)?.slice(0, 8) ?? "?"} -> ${nextSha.slice(0, 8)})`,
              });
            }
          }
        }
      }
    }

    const scope = env.verificationScope;
    if (!scope) continue;
    const envInspectedMap: Record<string, string> = {};
    for (const a of env.artifacts ?? []) {
      if (a.role === "inspected") {
        const p = normArtPath(a.path);
        if (p) envInspectedMap[p] = a.sha256;
      }
    }

    // 1) Structured artifact-, input-, and scenario/verifier-bound checks.
    const writtenThisEnv = new Set<string>();
    let envCheckIdx = 0;
    for (const rawCheck of scope.checks ?? []) {
      envCheckIdx += 1;
      const id = rawCheck.id.trim();
      if (!id) continue;
      const explicitPath = normArtPath(rawCheck.artifactPath) || undefined;
      if (explicitPath) {
        const unpathed = checksByKey.get(normCheckId(id));
        const hasOtherPathed = [...checksByKey.entries()].some(([k, v]) => k !== normCheckId(id) && normCheckId(v.id) === normCheckId(id));
        if (unpathed && !unpathed.artifactPath && !hasOtherPathed) {
          rekeySlot(normCheckId(id), checkCompositeKey(id, explicitPath), { ...unpathed, artifactPath: explicitPath });
        }
      }
      const inferredPath = explicitPath || (() => {
        const byId = [...checksByKey.values()].filter((v) => normCheckId(v.id) === normCheckId(id) && v.artifactPath);
        const uniqPaths = [...new Set(byId.map((v) => normArtPath(v.artifactPath)))].filter(Boolean);
        return uniqPaths.length === 1 ? uniqPaths[0] : undefined;
      })();
      const baseKey = checkCompositeKey(id, inferredPath);
      const effVerifierId = rawCheck.verifierId?.trim() || env.nodeId?.trim() || env.fromRole || undefined;
      const obsTag = checkObsTag({ scenario: rawCheck.scenario, verifierId: effVerifierId });

      if (rawCheck.supersedesCheckId?.trim()) {
        const supRaw = rawCheck.supersedesCheckId.trim(), supBase = checkCompositeKey(supRaw, inferredPath);
        const reqScen = normCheckId(rawCheck.scenario ?? "");
        for (const [k, v] of [...checksByKey.entries()]) {
          const vBase = checkCompositeKey(v.id, normArtPath(v.artifactPath) || undefined);
          if (k === supRaw || vBase === supBase || vBase === baseKey || normCheckId(v.id) === normCheckId(supRaw)) {
            const vScen = normCheckId(v.scenario ?? "");
            if (reqScen && vScen && reqScen !== vScen && !normCheckId(supRaw).includes(vScen)) continue;
            checksByKey.delete(k); checkInputDepsByKey.delete(k); checkInputShaByKey.delete(k); inheritedKeys.delete(k);
          }
        }
      }

      const matching = [...checksByKey.entries()].filter(([, v]) => {
        const vBase = checkCompositeKey(v.id, normArtPath(v.artifactPath) || undefined);
        return inferredPath ? vBase === baseKey : normCheckId(v.id) === normCheckId(id);
      });

      let targetKey = baseKey;
      let prev: VerificationCheckItem | undefined;
      if (matching.length > 0) {
        const sameObs = obsTag ? matching.find(([mk, v]) => !writtenThisEnv.has(mk) && checkObsTag(v) === obsTag) : undefined;
        if (sameObs) {
          [targetKey, prev] = sameObs;
        } else if (matching.length === 1 && !writtenThisEnv.has(matching[0]![0]) && (inheritedKeys.has(matching[0]![0]) || matching[0]![1].status === "pending")) {
          [targetKey, prev] = matching[0]!;
          inheritedKeys.delete(targetKey);
        } else if (inheritedKeys.size > 0 && matching.every(([k]) => inheritedKeys.has(k)) && rawCheck.status === "passed") {
          const reqScen = normCheckId(rawCheck.scenario ?? "");
          const openInh = matching.find(([, v]) => v.status !== "passed" && (!reqScen || !v.scenario || normCheckId(v.scenario) === reqScen)) ?? matching[0]!;
          [targetKey, prev] = openInh;
          inheritedKeys.delete(targetKey);
        } else {
          for (const [mk, mv] of matching) {
            const mTag = checkObsTag(mv) || "prior";
            const splitKey = `${baseKey}@${mTag}`;
            if (mk === baseKey && splitKey !== mk) {
              rekeySlot(mk, splitKey);
              if (writtenThisEnv.delete(mk)) writtenThisEnv.add(splitKey);
            }
          }
          const candKey = obsTag ? `${baseKey}@${obsTag}` : `${baseKey}@${checksByKey.size + 1}`;
          targetKey = writtenThisEnv.has(candKey) || checksByKey.has(candKey) ? `${candKey}#${envCheckIdx}` : candKey;
          prev = checksByKey.get(targetKey);
        }
      }
      writtenThisEnv.add(targetKey);

      const artPath = inferredPath || (prev?.artifactPath ? normArtPath(prev.artifactPath) : undefined);
      const mergedInputDigests: Record<string, string> = { ...(prev?.inputDigests ?? {}) };
      for (const [p, sha] of Object.entries(envInspectedMap)) if (p !== artPath) mergedInputDigests[p] = sha;
      for (const [rawP, sha] of Object.entries(rawCheck.inputDigests ?? {})) {
        const p = normArtPath(rawP);
        if (p && p !== artPath && sha) mergedInputDigests[p] = sha;
      }
      if (Object.keys(mergedInputDigests).length > 0) recordInputDigests(targetKey, artPath, mergedInputDigests);

      const liveSha = artPath ? latestShaByPath.get(artPath) : undefined;
      const effSha = rawCheck.artifactSha256?.trim() || liveSha || prev?.artifactSha256;
      const isStalePass = Boolean(rawCheck.status === "passed" && artPath && liveSha && effSha && effSha !== liveSha);
      const isMissingTargetPass = Boolean(rawCheck.status === "passed" && artPath && !liveSha && !rawCheck.artifactSha256?.trim());
      let staleInputDetail: string | undefined;
      if (rawCheck.status === "passed" && rawCheck.inputDigests) {
        for (const [rawP, expInSha] of Object.entries(rawCheck.inputDigests)) {
          const p = normArtPath(rawP);
          const curInSha = p ? latestShaByPath.get(p) : undefined;
          if (p && expInSha && curInSha && expInSha !== curInSha) {
            staleInputDetail = `stale: input "${p}" sha ${expInSha.slice(0, 8)} != current ${curInSha.slice(0, 8)}`;
            break;
          }
        }
      }
      const nextStatus = isStalePass || isMissingTargetPass || staleInputDetail ? "pending" : rawCheck.status;
      const nextDetail = isStalePass
        ? `stale: receipt sha ${effSha!.slice(0, 8)} != current ${liveSha!.slice(0, 8)}`
        : isMissingTargetPass
          ? "stale: artifact missing or unverified"
          : staleInputDetail ?? (rawCheck.detail?.trim() || undefined);
      const nextItem: VerificationCheckItem = {
        id: prev?.id ?? id,
        ...(rawCheck.label?.trim() ? { label: rawCheck.label.trim() } : prev?.label ? { label: prev.label } : {}),
        status: nextStatus,
        ...(artPath ? { artifactPath: artPath } : {}),
        ...(isMissingTargetPass ? {} : effSha ? { artifactSha256: isStalePass ? liveSha : effSha } : {}),
        ...(rawCheck.evidenceRef?.trim() ? { evidenceRef: rawCheck.evidenceRef.trim() } : {}),
        ...(nextDetail ? { detail: nextDetail } : {}),
        ...(effVerifierId ? { verifierId: effVerifierId } : prev?.verifierId ? { verifierId: prev.verifierId } : {}),
        ...(rawCheck.scenario?.trim() ? { scenario: rawCheck.scenario.trim() } : prev?.scenario ? { scenario: prev.scenario } : {}),
        ...(Object.keys(mergedInputDigests).length > 0 ? { inputDigests: mergedInputDigests } : {}),
        ...(rawCheck.supersedesCheckId?.trim() ? { supersedesCheckId: rawCheck.supersedesCheckId.trim() } : {}),
      };
      checksByKey.set(targetKey, nextItem);
      if (nextItem.status === "passed") {
        const hasOtherOpenSameId = [...checksByKey.values()].some((c) => normCheckId(c.id) === normCheckId(id) && c.status !== "passed");
        if (!hasOtherOpenSameId) {
          legacyPendingMap.delete(normScopeItem(id));
          if (nextItem.label) legacyPendingMap.delete(normScopeItem(nextItem.label));
        }
      }
    }

    for (const raw of scope.checked ?? []) {
      const item = raw.trim();
      if (!item) continue;
      const key = normScopeItem(item);
      if (!legacyCheckedMap.has(key)) legacyCheckedMap.set(key, item);
      legacyPendingMap.delete(key);
      for (const [ck, existing] of checksByKey.entries()) {
        if (existing.source === "legacy" && existing.status === "pending" && !existing.detail?.startsWith("stale:") && normCheckId(existing.id) === normCheckId(item)) {
          checksByKey.set(ck, { ...existing, status: "passed", detail: undefined });
        }
      }
    }
    for (const raw of [...(scope.unchecked ?? []), ...(scope.environmentGaps ?? [])]) {
      const item = raw.trim();
      if (!item) continue;
      const key = normScopeItem(item);
      if (![...checksByKey.values()].some((c) => normCheckId(c.id) === normCheckId(item)) && !legacyPendingMap.has(key)) legacyPendingMap.set(key, item);
    }
  }

  if (options?.cwd) {
    for (const [k, item] of checksByKey.entries()) {
      if (item.status !== "passed" || !item.inputDigests) continue;
      for (const [rawP, expSha] of Object.entries(item.inputDigests)) {
        const p = normArtPath(rawP);
        if (!p || !expSha) continue;
        const live = hashFileExactSync(path.resolve(options.cwd, p));
        if (!live || live.sha256 !== expSha) {
          checksByKey.set(k, { ...item, status: "pending", detail: !live ? `stale: input "${p}" missing on disk` : `stale: input "${p}" changed on disk (${expSha.slice(0, 8)} -> ${live.sha256.slice(0, 8)})` });
          break;
        }
      }
    }
  }
  const allChecks = [...checksByKey.values()], openChecks = allChecks.filter((c) => c.status !== "passed"), failedChecks = allChecks.filter((c) => c.status === "failed");
  const checkedList = [...allChecks.filter((c) => c.status === "passed").map((c) => (c.label && c.label !== c.id ? `${c.id}: ${c.label}` : c.id)), ...legacyCheckedMap.values()];
  const pendingList = [...openChecks.map(formatOpenCheckLabel), ...legacyPendingMap.values()];
  const mergedDeliverables = [...deliverablesByPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const mergedInspected = [...inspectedByPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const trackedMap = new Map<string, ArtifactRecord>();
  for (const c of allChecks) for (const [p, sha] of Object.entries(c.inputDigests ?? {})) {
    const np = normArtPath(p);
    if (np && sha && !trackedMap.has(np)) trackedMap.set(np, { path: np, sha256: sha, byteSize: 0, role: "inspected" });
  }
  for (const a of mergedInspected) trackedMap.set(a.path, a);
  for (const a of mergedDeliverables) trackedMap.set(a.path, a);
  const checkInputDeps: Record<string, string[]> = {};
  for (const [k, s] of checkInputDepsByKey.entries()) if (s.size > 0) checkInputDeps[k] = [...s].sort();
  return {
    checked: [...new Set(checkedList)], pending: [...new Set(pendingList)], checks: allChecks, openChecks, failedChecks,
    sourceArtifacts: mergedDeliverables.length > 0 ? mergedDeliverables : mergedInspected, inspectedArtifacts: mergedInspected,
    trackedArtifacts: [...trackedMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
    ...(Object.keys(checkInputDeps).length > 0 ? { checkInputDeps } : {}),
  };
}

export function buildInheritedCheckSeeds(ledger: AggregatedVerificationLedger, liveArtifacts?: readonly LiveArtifactState[]): VerificationCheckItem[] {
  const byKey = new Map<string, VerificationCheckItem>();
  const liveByPath = new Map((liveArtifacts ?? []).map((a) => [normArtPath(a.path), a]));
  const defaultArt = ledger.sourceArtifacts.length === 1 ? ledger.sourceArtifacts[0] : undefined;
  const inspectedPaths = ledger.inspectedArtifacts.map((a) => normArtPath(a.path));
  const baseCounts = new Map<string, number>();
  for (const c of ledger.checks) {
    const bKey = checkCompositeKey(c.id, normArtPath(c.artifactPath ?? defaultArt?.path) || undefined);
    baseCounts.set(bKey, (baseCounts.get(bKey) ?? 0) + 1);
  }
  for (let i = 0; i < ledger.checks.length; i++) {
    const c = ledger.checks[i]!;
    const artPath = normArtPath(c.artifactPath ?? defaultArt?.path) || undefined;
    const live = artPath ? liveByPath.get(artPath) : undefined;
    const ownDrifted = Boolean(live && (live.integrity !== "unchanged" || (live.currentSha256 && c.artifactSha256 && live.currentSha256 !== c.artifactSha256)));
    const baseKey = checkCompositeKey(c.id, artPath);
    const tag = checkObsTag(c);
    const key = (baseCounts.get(baseKey) ?? 0) > 1 ? `${baseKey}@${tag || i}` : baseKey;
    const depPaths = ledger.checkInputDeps?.[key] ?? ledger.checkInputDeps?.[baseKey] ?? (c.inputDigests ? Object.keys(c.inputDigests) : (artPath ? [] : inspectedPaths));
    const driftedDep = depPaths.map((p) => {
      const lp = liveByPath.get(normArtPath(p));
      if (!lp) return undefined;
      const expDepSha = c.inputDigests?.[normArtPath(p)] ?? lp.expectedSha256;
      return lp.integrity !== "unchanged" || (lp.currentSha256 && expDepSha && lp.currentSha256 !== expDepSha) ? lp : undefined;
    }).find(Boolean);
    if (c.status === "passed") {
      if ((ownDrifted && live) || driftedDep) {
        const refLive = ownDrifted && live ? live : driftedDep!;
        const expInSha = !ownDrifted ? c.inputDigests?.[normArtPath(refLive.path)] : undefined;
        const prevShort = ((ownDrifted ? c.artifactSha256 : expInSha) ?? refLive.expectedSha256).slice(0, 8);
        const detail = refLive.integrity === "missing"
          ? `stale: ${ownDrifted ? "artifact" : `input "${refLive.path}"`} missing on disk`
          : `stale: ${ownDrifted ? "artifact" : `input "${refLive.path}"`} changed between sessions (${prevShort} -> ${refLive.currentSha256!.slice(0, 8)})`;
        byKey.set(key, {
          id: c.id, ...(c.label ? { label: c.label } : {}), status: "pending", ...(artPath ? { artifactPath: artPath } : {}),
          ...(live?.currentSha256 ? { artifactSha256: live.currentSha256 } : {}),
          ...(c.verifierId ? { verifierId: c.verifierId } : {}), ...(c.scenario ? { scenario: c.scenario } : {}),
          ...(c.inputDigests ? { inputDigests: c.inputDigests } : {}), detail,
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
    if (ledger.openChecks.some((c) => formatOpenCheckLabel(c) === label)) continue;
    const artPath = defaultArt?.path ? normArtPath(defaultArt.path) : undefined;
    const key = checkCompositeKey(label, artPath);
    if (!byKey.has(key)) {
      const live = artPath ? liveByPath.get(artPath) : undefined;
      const sha = live?.integrity === "modified" ? (live.currentSha256 ?? defaultArt?.sha256) : live?.integrity === "missing" ? undefined : defaultArt?.sha256;
      const drifted = Boolean(live && live.integrity !== "unchanged");
      byKey.set(key, {
        id: label, status: "pending", source: drifted ? "structured" : "legacy",
        ...(artPath ? { artifactPath: artPath } : {}), ...(sha ? { artifactSha256: sha } : {}),
        ...(drifted ? { detail: live?.integrity === "missing" ? "stale: artifact missing on disk" : "stale: artifact changed between sessions" } : {}),
      });
    }
  }
  return [...byKey.values()];
}
