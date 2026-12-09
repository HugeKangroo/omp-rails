import { verifyPublishedArtifact, type PublishedTarget } from "./delivery-target.ts";
import { normalizeRelPath } from "../core/fs.ts";
import { isGateEnvelope, type ArtifactRecord, type HandoffEnvelope, type VerificationCheckItem } from "../core/types.ts";

const normScopeItem = (s: string): string => s.trim().toLowerCase().replace(/[\s:：,，;；]+/g, " ");
const normCheckId = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, " ");
const normArtPath = (p?: string): string => normalizeRelPath(p ?? "");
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

const LEGACY_INDEP_ROLE_IDS = new Set(["verifier", "reviewer", "qa", "vision"]);
const baseRoleToken = (id?: string): string => (id ? id.split("__", 1)[0]!.toLowerCase() : "");
const isIndependentVerifierId = (id?: string, indep?: ReadonlySet<string>): boolean =>
  Boolean(id && (indep ? (indep.has(id) || indep.has(id.split("__", 1)[0]!)) : LEGACY_INDEP_ROLE_IDS.has(baseRoleToken(id))));
const isIndependentEnv = (env: HandoffEnvelope, indep?: ReadonlySet<string>): boolean =>
  isGateEnvelope(env) || Boolean(env.isIndependentVerifier) || isIndependentVerifierId(env.fromRole, indep)
  || Boolean(env.verificationEvidence?.length && (env.artifacts ?? []).every((a) => a.role === "inspected"));

export function aggregatePendingVerification(
  envelopes: readonly (HandoffEnvelope | null | undefined)[],
  options?: { inheritedChecks?: readonly VerificationCheckItem[]; cwd?: string; target?: PublishedTarget | null; independentRoles?: ReadonlySet<string> },
): AggregatedVerificationLedger {
  const checksByKey = new Map<string, VerificationCheckItem>(), inheritedKeys = new Set<string>(), independentCheckKeys = new Set<string>();
  const legacyCheckedMap = new Map<string, string>(), legacyPendingMap = new Map<string, string>();
  const deliverablesByPath = new Map<string, ArtifactRecord>(), inspectedByPath = new Map<string, ArtifactRecord>();
  const latestShaByPath = new Map<string, string>(), checkInputDepsByKey = new Map<string, Set<string>>(), checkInputShaByKey = new Map<string, Map<string, string>>();
  const recordInputDigests = (key: string, artPath: string | undefined, digests: Record<string, string | undefined>): void => {
    const deps = checkInputDepsByKey.get(key) ?? new Set<string>(), shas = checkInputShaByKey.get(key) ?? new Map<string, string>();
    for (const [rawP, sha] of Object.entries(digests)) { const p = normArtPath(rawP); if (!p || p === artPath) continue; deps.add(p); if (sha) shas.set(p, sha); }
    if (deps.size > 0) checkInputDepsByKey.set(key, deps);
    if (shas.size > 0) checkInputShaByKey.set(key, shas);
  };
  const rekeySlot = (oldKey: string, newKey: string, updated?: VerificationCheckItem): void => {
    const cur = updated ?? checksByKey.get(oldKey);
    if (!cur) return;
    if (oldKey !== newKey) {
      checksByKey.delete(oldKey);
      const deps = checkInputDepsByKey.get(oldKey); if (deps) { checkInputDepsByKey.delete(oldKey); checkInputDepsByKey.set(newKey, deps); }
      const shas = checkInputShaByKey.get(oldKey); if (shas) { checkInputShaByKey.delete(oldKey); checkInputShaByKey.set(newKey, shas); }
      if (inheritedKeys.delete(oldKey)) inheritedKeys.add(newKey);
      if (independentCheckKeys.delete(oldKey)) independentCheckKeys.add(newKey);
    }
    checksByKey.set(newKey, cur);
  };
  const seedCounts = new Map<string, number>();
  for (const seed of options?.inheritedChecks ?? []) { const id = seed.id.trim(); if (!id) continue; const bk = checkCompositeKey(id, normArtPath(seed.artifactPath) || undefined); seedCounts.set(bk, (seedCounts.get(bk) ?? 0) + 1); }
  for (const seed of options?.inheritedChecks ?? []) {
    const id = seed.id.trim(); if (!id) continue;
    const artPath = normArtPath(seed.artifactPath) || undefined, baseKey = checkCompositeKey(id, artPath), tag = checkObsTag(seed);
    const key = (seedCounts.get(baseKey) ?? 0) > 1 && tag ? `${baseKey}@${tag}` : baseKey;
    checksByKey.set(key, { ...seed, id, ...(artPath ? { artifactPath: artPath } : {}) }); inheritedKeys.add(key);
    if (id === "independent_verify" || isIndependentVerifierId(seed.verifierId, options?.independentRoles)) independentCheckKeys.add(key);
    if (artPath && seed.artifactSha256) latestShaByPath.set(artPath, seed.artifactSha256);
    if (seed.inputDigests) {
      recordInputDigests(key, artPath, seed.inputDigests);
      for (const [rawP, sha] of Object.entries(seed.inputDigests)) { const p = normArtPath(rawP); if (p && sha && !latestShaByPath.has(p)) latestShaByPath.set(p, sha); }
    }
  }
  for (const env of envelopes) {
    if (!env) continue;
    for (const rawDel of env.deletedFiles ?? []) {
      const delPath = normArtPath(rawDel); if (!delPath) continue;
      deliverablesByPath.delete(delPath); inspectedByPath.delete(delPath); latestShaByPath.delete(delPath);
      for (const [k, item] of checksByKey.entries()) {
        if (normArtPath(item.artifactPath) === delPath) {
          checksByKey.set(k, { id: item.id, ...(item.label ? { label: item.label } : {}), status: "pending", artifactPath: item.artifactPath, ...(item.verifierId ? { verifierId: item.verifierId } : {}), ...(item.scenario ? { scenario: item.scenario } : {}), ...(item.inputDigests ? { inputDigests: item.inputDigests } : {}), detail: "stale: artifact deleted" });
        } else if (item.status === "passed" && (checkInputDepsByKey.get(k)?.has(delPath) || (item.inputDigests && delPath in item.inputDigests))) {
          checksByKey.set(k, { ...item, status: "pending", detail: `stale: input "${delPath}" deleted` });
        }
      }
    }
    const updatedPathsThisStage = new Map<string, { prevSha?: string; nextSha: string }>(), mutatedInThisEnv = new Set<string>();
    for (const art of env.artifacts ?? []) {
      const artPath = normArtPath(art.path), prevSha = latestShaByPath.get(artPath);
      if (art.role !== "inspected") { deliverablesByPath.set(artPath, { ...art, path: artPath }); mutatedInThisEnv.add(artPath); }
      else inspectedByPath.set(artPath, { ...art, path: artPath });
      if (prevSha && prevSha !== art.sha256) updatedPathsThisStage.set(artPath, { prevSha, nextSha: art.sha256 });
      latestShaByPath.set(artPath, art.sha256);
    }
    for (const [changedPath, { prevSha, nextSha }] of updatedPathsThisStage.entries()) {
      for (const [k, item] of checksByKey.entries()) {
        if (normArtPath(item.artifactPath) === changedPath && item.artifactSha256 && item.artifactSha256 !== nextSha) {
          if (item.status === "passed" || item.status === "failed") {
            checksByKey.set(k, { ...item, status: "pending", artifactSha256: nextSha, detail: item.status === "failed" ? `stale: artifact updated after failed check (${prevSha?.slice(0, 8) ?? "?"} -> ${nextSha.slice(0, 8)})` : `stale: artifact updated (${prevSha?.slice(0, 8) ?? "?"} -> ${nextSha.slice(0, 8)})` });
          }
          continue;
        }
        if (item.status === "passed" && (checkInputDepsByKey.get(k)?.has(changedPath) || Boolean(item.inputDigests && changedPath in item.inputDigests))) {
          const expSha = checkInputShaByKey.get(k)?.get(changedPath) ?? item.inputDigests?.[changedPath] ?? prevSha;
          if (!expSha || expSha !== nextSha) checksByKey.set(k, { ...item, status: "pending", detail: `stale: input "${changedPath}" updated (${(expSha ?? prevSha)?.slice(0, 8) ?? "?"} -> ${nextSha.slice(0, 8)})` });
        }
      }
    }
    const consults = env.consultations ?? [];
    for (let ci = 0; ci < consults.length; ci++) {
      const c = consults[ci]!, srcSig = (c.sourceArtifacts ?? []).map((s) => `${normArtPath(s.path)}:${s.sha256}`).sort().join("|");
      if (consults.slice(ci + 1).some((later) => later.targetRole === c.targetRole && later.verdict === "ready" && (!srcSig || (later.sourceArtifacts ?? []).map((s) => `${normArtPath(s.path)}:${s.sha256}`).sort().join("|") === srcSig) && !later.uncoveredItems?.length && !later.verificationChecks?.some((x) => x.status !== "passed"))) continue;
      for (const cc of c.verificationChecks ?? []) {
        const cid = cc.id.trim(); if (cc.status === "passed" || !cid) continue;
        const cPath = normArtPath(cc.artifactPath) || undefined, cTag = checkObsTag({ scenario: cc.scenario, verifierId: cc.verifierId ?? c.targetRole });
        const cKey = cTag ? `${checkCompositeKey(cid, cPath)}@${cTag}` : checkCompositeKey(cid, cPath);
        checksByKey.set(cKey, { ...cc, id: cid, ...(cPath ? { artifactPath: cPath } : {}), verifierId: cc.verifierId ?? c.targetRole });
        if (isIndependentVerifierId(c.targetRole, options?.independentRoles)) independentCheckKeys.add(cKey);
      }
      for (const rawGap of c.uncoveredItems ?? []) {
        const gap = rawGap.trim(), gk = normScopeItem(gap);
        if (gap && !legacyPendingMap.has(gk) && ![...checksByKey.values()].some((x) => x.status === "passed" && (normCheckId(x.id) === normCheckId(gap) || (x.label && normCheckId(x.label) === normCheckId(gap))))) legacyPendingMap.set(gk, gap);
      }
    }
    const scope = env.verificationScope;
    if (env.verdict === "ready" && !(scope?.checks ?? []).some((x) => x.status === "failed")) {
      const verifiedNow = new Map<string, string>();
      if (isIndependentEnv(env, options?.independentRoles)) {
        for (const a of env.artifacts ?? []) {
          const p = normArtPath(a.path);
          if (a.role === "inspected" && p && !mutatedInThisEnv.has(p) && a.sha256 === latestShaByPath.get(p)) verifiedNow.set(p, env.fromRole);
        }
        if (isGateEnvelope(env) || (env.verificationEvidence?.length && (env.artifacts ?? []).length === 0)) {
          for (const [p] of deliverablesByPath) if (!mutatedInThisEnv.has(p)) verifiedNow.set(p, env.fromRole);
        }
      }
      for (const c of env.consultations ?? []) {
        if (c.verdict !== "ready" || c.uncoveredItems?.length || (c.verificationChecks ?? []).some((x) => x.status !== "passed")) continue;
        for (const sa of c.sourceArtifacts ?? []) { const p = normArtPath(sa.path); if (p && sa.sha256 === latestShaByPath.get(p)) verifiedNow.set(p, c.targetRole); }
      }
      if (verifiedNow.size > 0) {
        for (const [ck, item] of checksByKey.entries()) {
          const p = item.artifactPath ? normArtPath(item.artifactPath) : "";
          const verifier = item.id === "independent_verify" && item.status === "pending" && p ? verifiedNow.get(p) : undefined;
          if (verifier) checksByKey.set(ck, { ...item, status: "passed", artifactSha256: latestShaByPath.get(p) ?? item.artifactSha256, verifierId: verifier, detail: `re-verified by ${verifier}` });
        }
      }
    }
    if (!scope) continue;
    const envInspectedMap: Record<string, string> = {};
    for (const a of env.artifacts ?? []) if (a.role === "inspected") { const p = normArtPath(a.path); if (p) envInspectedMap[p] = a.sha256; }
    const writtenThisEnv = new Set<string>();
    let envCheckIdx = 0;
    for (const rawCheck of scope.checks ?? []) {
      envCheckIdx += 1;
      const id = rawCheck.id.trim(); if (!id) continue;
      const explicitPath = normArtPath(rawCheck.artifactPath) || undefined;
      if (explicitPath) {
        const unpathed = checksByKey.get(normCheckId(id));
        if (unpathed && !unpathed.artifactPath && ![...checksByKey.entries()].some(([k, v]) => k !== normCheckId(id) && normCheckId(v.id) === normCheckId(id))) rekeySlot(normCheckId(id), checkCompositeKey(id, explicitPath), { ...unpathed, artifactPath: explicitPath });
      }
      const inferredPath = explicitPath || (() => { const uniq = [...new Set([...checksByKey.values()].filter((v) => normCheckId(v.id) === normCheckId(id) && v.artifactPath).map((v) => normArtPath(v.artifactPath)))].filter(Boolean); return uniq.length === 1 ? uniq[0] : undefined; })();
      const baseKey = checkCompositeKey(id, inferredPath);
      const envIsIndependent = isIndependentEnv(env, options?.independentRoles);
      const rawVerifierId = rawCheck.verifierId?.trim();
      // Non-independent writers cannot spoof an independent verifier role identity via rawCheck.verifierId.
      const effVerifierId = (!envIsIndependent && rawVerifierId && isIndependentVerifierId(rawVerifierId, options?.independentRoles))
        ? (env.nodeId?.trim() || env.fromRole || undefined)
        : (rawVerifierId || env.nodeId?.trim() || env.fromRole || undefined);
      const obsTag = checkObsTag({ scenario: rawCheck.scenario, verifierId: effVerifierId });
      const isProtectedIndependentEntry = (key: string, entry: VerificationCheckItem): boolean =>
        !envIsIndependent
        && (
          entry.id === "independent_verify"
          || independentCheckKeys.has(key)
          || isIndependentVerifierId(entry.verifierId, options?.independentRoles)
        );
      if (rawCheck.supersedesCheckId?.trim()) {
        const supRaw = rawCheck.supersedesCheckId.trim(), supBase = checkCompositeKey(supRaw, inferredPath), reqScen = normCheckId(rawCheck.scenario ?? "");
        for (const [k, v] of [...checksByKey.entries()]) {
          const vPath = normArtPath(v.artifactPath) || undefined, vBase = checkCompositeKey(v.id, vPath);
          if (inferredPath && vPath && vPath !== inferredPath && !supRaw.includes(vPath)) continue;
          if (k === supRaw || vBase === supBase || vBase === baseKey || normCheckId(v.id) === normCheckId(supRaw)) {
            const vScen = normCheckId(v.scenario ?? "");
            if (reqScen && vScen && reqScen !== vScen && !normCheckId(supRaw).includes(vScen)) continue;
            // Non-independent writers can never erase open/failed independent verifier entries via supersedesCheckId.
            if (isProtectedIndependentEntry(k, v)) continue;
            checksByKey.delete(k); checkInputDepsByKey.delete(k); checkInputShaByKey.delete(k); inheritedKeys.delete(k); independentCheckKeys.delete(k);
          }
        }
      }
      const matching = [...checksByKey.entries()].filter(([, v]) => inferredPath ? checkCompositeKey(v.id, normArtPath(v.artifactPath) || undefined) === baseKey : normCheckId(v.id) === normCheckId(id));
      let targetKey = baseKey, prev: VerificationCheckItem | undefined;
      if (matching.length > 0) {
        const blockedSelfClear = Boolean(
          rawCheck.status === "passed"
          && !envIsIndependent
          && matching.some(([mk, cand]) =>
            cand.id === "independent_verify"
            || ((independentCheckKeys.has(mk) || isIndependentVerifierId(cand.verifierId, options?.independentRoles))
              && (cand.status !== "passed" || Boolean(inferredPath && mutatedInThisEnv.has(inferredPath))))),
        );
        const sameObs = !blockedSelfClear && obsTag
          ? matching.find(([mk, v]) => !writtenThisEnv.has(mk) && !isProtectedIndependentEntry(mk, v) && checkObsTag(v) === obsTag)
          : undefined;
        if (sameObs) [targetKey, prev] = sameObs;
        else if (!blockedSelfClear && matching.length === 1 && !writtenThisEnv.has(matching[0]![0]) && (inheritedKeys.has(matching[0]![0]) || matching[0]![1].status === "pending")) { [targetKey, prev] = matching[0]!; inheritedKeys.delete(targetKey); }
        else if (!blockedSelfClear && inheritedKeys.size > 0 && matching.every(([k]) => inheritedKeys.has(k)) && rawCheck.status === "passed") {
          const reqScen = normCheckId(rawCheck.scenario ?? "");
          [targetKey, prev] = matching.find(([, v]) => v.status !== "passed" && (!reqScen || !v.scenario || normCheckId(v.scenario) === reqScen)) ?? matching[0]!;
          inheritedKeys.delete(targetKey);
        } else {
          for (const [mk, mv] of matching) { const sk = `${baseKey}@${checkObsTag(mv) || "prior"}`; if (mk === baseKey && sk !== mk) { rekeySlot(mk, sk); if (writtenThisEnv.delete(mk)) writtenThisEnv.add(sk); } }
          const candKey = obsTag ? `${baseKey}@${obsTag}` : `${baseKey}@${checksByKey.size + 1}`;
          targetKey = writtenThisEnv.has(candKey) || checksByKey.has(candKey) ? `${candKey}#${envCheckIdx}` : candKey;
          prev = checksByKey.get(targetKey);
        }
      }
      writtenThisEnv.add(targetKey);
      if (envIsIndependent) independentCheckKeys.add(targetKey);
      const artPath = inferredPath || (prev?.artifactPath ? normArtPath(prev.artifactPath) : undefined), mergedInputDigests: Record<string, string> = { ...(prev?.inputDigests ?? {}) };
      for (const [p, sha] of Object.entries(envInspectedMap)) if (p !== artPath) mergedInputDigests[p] = sha;
      for (const [rawP, sha] of Object.entries(rawCheck.inputDigests ?? {})) { const p = normArtPath(rawP); if (p && p !== artPath && sha) mergedInputDigests[p] = sha; }
      if (Object.keys(mergedInputDigests).length > 0) recordInputDigests(targetKey, artPath, mergedInputDigests);
      const liveSha = artPath ? latestShaByPath.get(artPath) : undefined, effSha = rawCheck.artifactSha256?.trim() || liveSha || prev?.artifactSha256;
      const isStalePass = Boolean(rawCheck.status === "passed" && artPath && liveSha && effSha && effSha !== liveSha);
      const isMissingTargetPass = Boolean(rawCheck.status === "passed" && artPath && !liveSha && !rawCheck.artifactSha256?.trim());
      let staleInputDetail: string | undefined;
      if (rawCheck.status === "passed" && rawCheck.inputDigests) {
        for (const [rawP, expInSha] of Object.entries(rawCheck.inputDigests)) {
          const p = normArtPath(rawP), curInSha = p ? latestShaByPath.get(p) : undefined;
          if (p && expInSha && curInSha && expInSha !== curInSha) { staleInputDetail = `stale: input "${p}" sha ${expInSha.slice(0, 8)} != current ${curInSha.slice(0, 8)}`; break; }
        }
      }
      const nextStatus = isStalePass || isMissingTargetPass || staleInputDetail ? "pending" : rawCheck.status;
      const nextDetail = isStalePass ? `stale: receipt sha ${effSha!.slice(0, 8)} != current ${liveSha!.slice(0, 8)}` : isMissingTargetPass ? "stale: artifact missing or unverified" : staleInputDetail ?? (rawCheck.detail?.trim() || undefined);
      const nextItem: VerificationCheckItem = {
        id: prev?.id ?? id, ...(rawCheck.label?.trim() ? { label: rawCheck.label.trim() } : prev?.label ? { label: prev.label } : {}), status: nextStatus,
        ...(artPath ? { artifactPath: artPath } : {}), ...(isMissingTargetPass ? {} : effSha ? { artifactSha256: isStalePass ? liveSha : effSha } : {}),
        ...(rawCheck.evidenceRef?.trim() ? { evidenceRef: rawCheck.evidenceRef.trim() } : {}), ...(nextDetail ? { detail: nextDetail } : {}),
        ...(effVerifierId ? { verifierId: effVerifierId } : prev?.verifierId ? { verifierId: prev.verifierId } : {}),
        ...(rawCheck.scenario?.trim() ? { scenario: rawCheck.scenario.trim() } : prev?.scenario ? { scenario: prev.scenario } : {}),
        ...(Object.keys(mergedInputDigests).length > 0 ? { inputDigests: mergedInputDigests } : {}), ...(rawCheck.supersedesCheckId?.trim() ? { supersedesCheckId: rawCheck.supersedesCheckId.trim() } : {}),
        ...(rawCheck.judge ? { judge: rawCheck.judge } : prev?.judge ? { judge: prev.judge } : {}),
        ...(rawCheck.observedValue !== undefined ? { observedValue: rawCheck.observedValue } : {}),
        ...(rawCheck.expectedRule?.trim() ? { expectedRule: rawCheck.expectedRule.trim() } : prev?.expectedRule ? { expectedRule: prev.expectedRule } : {}),
      };
      checksByKey.set(targetKey, nextItem);
      if (nextItem.status === "passed" && ![...checksByKey.values()].some((c) => normCheckId(c.id) === normCheckId(id) && c.status !== "passed")) {
        legacyPendingMap.delete(normScopeItem(id)); if (nextItem.label) legacyPendingMap.delete(normScopeItem(nextItem.label));
      }
    }
    for (const raw of scope.checked ?? []) {
      const item = raw.trim(); if (!item) continue;
      const key = normScopeItem(item);
      if (!legacyCheckedMap.has(key)) legacyCheckedMap.set(key, item);
      legacyPendingMap.delete(key);
      for (const [ck, existing] of checksByKey.entries()) if (existing.source === "legacy" && existing.status === "pending" && !existing.detail?.startsWith("stale:") && normCheckId(existing.id) === normCheckId(item)) checksByKey.set(ck, { ...existing, status: "passed", detail: undefined });
    }
    for (const raw of [...(scope.unchecked ?? []), ...(scope.environmentGaps ?? [])]) {
      const item = raw.trim(); if (!item) continue;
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
        const live = verifyPublishedArtifact(options.cwd, p, { sha256: expSha }, options.target);
        if (!live.ok) {
          const location = options.target?.mergedRef ? "in preview" : "on disk";
          const detail = live.reason === "missing" ? `missing ${location}` : `changed ${location} (${live.reason})`;
          checksByKey.set(k, { ...item, status: "pending", detail: `stale: input "${p}" ${detail}` });
          break;
        }
      }
    }
  }
  const allChecks = [...checksByKey.values()], openChecks = allChecks.filter((c) => c.status !== "passed"), failedChecks = allChecks.filter((c) => c.status === "failed");
  const checkedList = [...allChecks.filter((c) => c.status === "passed").map((c) => (c.label && c.label !== c.id ? `${c.id}: ${c.label}` : c.id)), ...legacyCheckedMap.values()];
  const pendingList = [...openChecks.map(formatOpenCheckLabel), ...legacyPendingMap.values()];
  const mergedDeliverables = [...deliverablesByPath.values()].sort((a, b) => a.path.localeCompare(b.path)), mergedInspected = [...inspectedByPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const trackedMap = new Map<string, ArtifactRecord>();
  for (const c of allChecks) for (const [p, sha] of Object.entries(c.inputDigests ?? {})) { const np = normArtPath(p); if (np && sha && !trackedMap.has(np)) trackedMap.set(np, { path: np, sha256: sha, byteSize: 0, role: "inspected" }); }
  for (const a of [...mergedInspected, ...mergedDeliverables]) trackedMap.set(a.path, a);
  const checkInputDeps: Record<string, string[]> = {};
  for (const [k, s] of checkInputDepsByKey.entries()) if (s.size > 0) checkInputDeps[k] = [...s].sort();
  return { checked: [...new Set(checkedList)], pending: [...new Set(pendingList)], checks: allChecks, openChecks, failedChecks, sourceArtifacts: mergedDeliverables.length > 0 ? mergedDeliverables : mergedInspected, inspectedArtifacts: mergedInspected, trackedArtifacts: [...trackedMap.values()].sort((a, b) => a.path.localeCompare(b.path)), ...(Object.keys(checkInputDeps).length > 0 ? { checkInputDeps } : {}) };
}

export function buildInheritedCheckSeeds(ledger: AggregatedVerificationLedger, liveArtifacts?: readonly LiveArtifactState[]): VerificationCheckItem[] {
  const byKey = new Map<string, VerificationCheckItem>(), liveByPath = new Map((liveArtifacts ?? []).map((a) => [normArtPath(a.path), a]));
  const defaultArt = ledger.sourceArtifacts.length === 1 ? ledger.sourceArtifacts[0] : undefined, inspectedPaths = ledger.inspectedArtifacts.map((a) => normArtPath(a.path));
  const baseCounts = new Map<string, number>();
  for (const c of ledger.checks) { const bKey = checkCompositeKey(c.id, normArtPath(c.artifactPath ?? defaultArt?.path) || undefined); baseCounts.set(bKey, (baseCounts.get(bKey) ?? 0) + 1); }
  for (let i = 0; i < ledger.checks.length; i++) {
    const c = ledger.checks[i]!, artPath = normArtPath(c.artifactPath ?? defaultArt?.path) || undefined, live = artPath ? liveByPath.get(artPath) : undefined;
    const ownDrifted = Boolean(live && (live.integrity !== "unchanged" || (live.currentSha256 && c.artifactSha256 && live.currentSha256 !== c.artifactSha256)));
    const baseKey = checkCompositeKey(c.id, artPath), tag = checkObsTag(c), key = (baseCounts.get(baseKey) ?? 0) > 1 ? `${baseKey}@${tag || i}` : baseKey;
    const depPaths = ledger.checkInputDeps?.[key] ?? ledger.checkInputDeps?.[baseKey] ?? (c.inputDigests ? Object.keys(c.inputDigests) : (artPath ? [] : inspectedPaths));
    const driftedDep = depPaths.map((p) => { const lp = liveByPath.get(normArtPath(p)); if (!lp) return undefined; const expDepSha = c.inputDigests?.[normArtPath(p)] ?? lp.expectedSha256; return lp.integrity !== "unchanged" || (lp.currentSha256 && expDepSha && lp.currentSha256 !== expDepSha) ? lp : undefined; }).find(Boolean);
    if (c.status === "passed") {
      if ((ownDrifted && live) || driftedDep) {
        const refLive = ownDrifted && live ? live : driftedDep!, expInSha = !ownDrifted ? c.inputDigests?.[normArtPath(refLive.path)] : undefined;
        const prevShort = ((ownDrifted ? c.artifactSha256 : expInSha) ?? refLive.expectedSha256).slice(0, 8);
        const detail = refLive.integrity === "missing" ? `stale: ${ownDrifted ? "artifact" : `input "${refLive.path}"`} missing on disk` : `stale: ${ownDrifted ? "artifact" : `input "${refLive.path}"`} changed between sessions (${prevShort} -> ${refLive.currentSha256?.slice(0, 8) ?? "unavailable"})`;
        byKey.set(key, { id: c.id, ...(c.label ? { label: c.label } : {}), status: "pending", ...(artPath ? { artifactPath: artPath } : {}), ...(live?.currentSha256 ? { artifactSha256: live.currentSha256 } : {}), ...(c.verifierId ? { verifierId: c.verifierId } : {}), ...(c.scenario ? { scenario: c.scenario } : {}), ...(c.inputDigests ? { inputDigests: c.inputDigests } : {}), detail });
      } else byKey.set(key, { ...c, ...(artPath ? { artifactPath: artPath } : {}) });
      continue;
    }
    const nextOpen: VerificationCheckItem = { ...c, ...(artPath ? { artifactPath: artPath } : {}) };
    if (live?.integrity === "modified" && live.currentSha256) nextOpen.artifactSha256 = live.currentSha256;
    else if (live?.integrity === "missing") { delete nextOpen.artifactSha256; nextOpen.detail = nextOpen.detail ? `${nextOpen.detail}; artifact missing on disk` : "stale: artifact missing on disk"; }
    byKey.set(key, nextOpen);
  }
  if (ledger.checks.length === 0 && ledger.checked.length > 0 && liveArtifacts?.some((a) => a.integrity !== "unchanged")) {
    const driftedList = liveArtifacts.filter((a) => a.integrity !== "unchanged").map((a) => a.path).join(", ");
    for (const label of ledger.checked) { const key = checkCompositeKey(label, defaultArt?.path); if (!byKey.has(key)) byKey.set(key, { id: label, status: "pending", source: "structured", ...(defaultArt?.path ? { artifactPath: normArtPath(defaultArt.path) } : {}), detail: `stale: artifact changed (${driftedList})` }); }
  }
  for (const label of ledger.pending) {
    if (ledger.openChecks.some((c) => formatOpenCheckLabel(c) === label)) continue;
    const artPath = defaultArt?.path ? normArtPath(defaultArt.path) : undefined, key = checkCompositeKey(label, artPath);
    if (!byKey.has(key)) {
      const live = artPath ? liveByPath.get(artPath) : undefined, sha = live?.integrity === "modified" ? (live.currentSha256 ?? defaultArt?.sha256) : live?.integrity === "missing" ? undefined : defaultArt?.sha256, drifted = Boolean(live && live.integrity !== "unchanged");
      byKey.set(key, { id: label, status: "pending", source: drifted ? "structured" : "legacy", ...(artPath ? { artifactPath: artPath } : {}), ...(sha ? { artifactSha256: sha } : {}), ...(drifted ? { detail: live?.integrity === "missing" ? "stale: artifact missing on disk" : "stale: artifact changed between sessions" } : {}) });
    }
  }
  return [...byKey.values()];
}
