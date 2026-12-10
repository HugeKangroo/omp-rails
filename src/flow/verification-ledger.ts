import { verifyPublishedArtifact, type PublishedTarget } from "./delivery-target.ts";
import { normalizeRelPath } from "../core/fs.ts";
import { isGateEnvelope, type ArtifactRecord, type ConsultationRecord, type HandoffEnvelope, type VerificationCheckItem, type VerificationScope } from "../core/types.ts";

const normScopeItem = (s: string): string => s.trim().toLowerCase().replace(/[\s:：,，;；]+/g, " ");
const normCheckId = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, " ");
const normArtPath = (p?: string): string => normalizeRelPath(p ?? "");
const checkCompositeKey = (id: string, artifactPath?: string): string => {
  const nId = normCheckId(id), nPath = normArtPath(artifactPath);
  return nPath ? `${nId}::${nPath}` : nId;
};
const checkObsTag = (c: { scenario?: string; verifierId?: string }): string => normCheckId(c.scenario?.trim() || c.verifierId?.trim() || "");
const LEGACY_INDEP_ROLE_IDS = new Set(["verifier", "reviewer", "qa", "vision"]);
const baseRoleToken = (id?: string): string => (id ? id.split("__", 1)[0]!.toLowerCase() : "");
const isIndependentVerifierId = (id?: string, indep?: ReadonlySet<string>): boolean =>
  Boolean(id && (indep ? (indep.has(id) || indep.has(id.split("__", 1)[0]!)) : LEGACY_INDEP_ROLE_IDS.has(baseRoleToken(id))));
const isIndependentEnv = (env: HandoffEnvelope, indep?: ReadonlySet<string>): boolean =>
  isGateEnvelope(env) || Boolean(env.isIndependentVerifier) || isIndependentVerifierId(env.fromRole, indep);
const consultSourceSig = (c: ConsultationRecord): string =>
  (c.sourceArtifacts ?? []).map((s) => `${normArtPath(s.path)}:${s.sha256}`).sort().join("|");

export interface LiveArtifactState { path: string; expectedSha256: string; currentSha256: string | null; integrity: "unchanged" | "modified" | "missing"; }
export interface AggregatedVerificationLedger {
  checked: string[]; pending: string[]; checks: VerificationCheckItem[]; openChecks: VerificationCheckItem[];
  failedChecks: VerificationCheckItem[]; sourceArtifacts: ArtifactRecord[]; inspectedArtifacts: ArtifactRecord[];
  trackedArtifacts: ArtifactRecord[]; checkInputDeps?: Record<string, string[]>;
}

export function formatOpenCheckLabel(item: VerificationCheckItem): string {
  const base = item.label && item.label !== item.id ? `${item.id}: ${item.label}` : item.id;
  const art = item.artifactPath ? ` [${item.artifactPath}${item.artifactSha256 ? `#${item.artifactSha256.slice(0, 8)}` : ""}]` : "";
  return `${base}${art}${item.status === "failed" ? " (failed)" : ""}${item.detail ? ` — ${item.detail}` : ""}`;
}

export function filterActiveRevisionEnvelopes(
  envelopes: readonly HandoffEnvelope[], targetRev?: number, reusedHandoffIds?: ReadonlySet<string>,
): HandoffEnvelope[] {
  const maxRev = targetRev ?? Math.max(0, ...envelopes.map((e) => e.mandateRev ?? 0));
  if (maxRev <= 1) return [...envelopes];
  const activeIds = new Set<string>();
  for (const e of envelopes) if ((e.mandateRev ?? maxRev) >= maxRev || reusedHandoffIds?.has(e.id)) activeIds.add(e.id);
  return activeIds.size > 0 ? envelopes.filter((e) => activeIds.has(e.id)) : [...envelopes];
}

function copyPendingMeta(src: VerificationCheckItem, detail: string, artPath?: string, sha?: string): VerificationCheckItem {
  const out: VerificationCheckItem = { id: src.id, status: "pending", detail };
  if (src.label) out.label = src.label;
  if (artPath) out.artifactPath = artPath;
  if (sha) out.artifactSha256 = sha;
  if (src.verifierId) out.verifierId = src.verifierId;
  if (src.scenario) out.scenario = src.scenario;
  if (src.inputDigests) out.inputDigests = src.inputDigests;
  return out;
}

function assignOptionalCheckMeta(item: VerificationCheckItem, raw: VerificationCheckItem, prev: VerificationCheckItem | undefined, verifier?: string): void {
  const label = raw.label?.trim() || prev?.label; if (label) item.label = label;
  const ev = raw.evidenceRef?.trim(); if (ev) item.evidenceRef = ev;
  const v = verifier || prev?.verifierId; if (v) item.verifierId = v;
  const sc = raw.scenario?.trim() || prev?.scenario; if (sc) item.scenario = sc;
  const sup = raw.supersedesCheckId?.trim(); if (sup) item.supersedesCheckId = sup;
  const judge = raw.judge ?? prev?.judge; if (judge) item.judge = judge;
  if (raw.observedValue !== undefined) item.observedValue = raw.observedValue;
  const rule = raw.expectedRule?.trim() || prev?.expectedRule; if (rule) item.expectedRule = rule;
}

class VerificationLedgerBuilder {
  private readonly acc = {
    checksByKey: new Map<string, VerificationCheckItem>(), inheritedKeys: new Set<string>(), independentCheckKeys: new Set<string>(),
    legacyCheckedMap: new Map<string, string>(), legacyPendingMap: new Map<string, string>(),
    deliverablesByPath: new Map<string, ArtifactRecord>(), inspectedByPath: new Map<string, ArtifactRecord>(), latestShaByPath: new Map<string, string>(),
    checkInputDepsByKey: new Map<string, Set<string>>(), checkInputShaByKey: new Map<string, Map<string, string>>(),
  };
  constructor(private readonly independentRoles?: ReadonlySet<string>) {}

  private isProtected(envIsIndep: boolean, key: string, entry: VerificationCheckItem): boolean {
    return !envIsIndep && (entry.id === "independent_verify" || this.acc.independentCheckKeys.has(key) || isIndependentVerifierId(entry.verifierId, this.independentRoles));
  }
  private recordInputDigests(key: string, artPath: string | undefined, digests: Record<string, string | undefined>): void {
    const deps = this.acc.checkInputDepsByKey.get(key) ?? new Set<string>(), shas = this.acc.checkInputShaByKey.get(key) ?? new Map<string, string>();
    for (const [rawP, sha] of Object.entries(digests)) { const p = normArtPath(rawP); if (!p || p === artPath) continue; deps.add(p); if (sha) shas.set(p, sha); }
    if (deps.size > 0) this.acc.checkInputDepsByKey.set(key, deps);
    if (shas.size > 0) this.acc.checkInputShaByKey.set(key, shas);
  }
  private rekeySlot(oldKey: string, newKey: string, updated?: VerificationCheckItem): void {
    const cur = updated ?? this.acc.checksByKey.get(oldKey);
    if (!cur) return;
    if (oldKey !== newKey) {
      this.acc.checksByKey.delete(oldKey);
      const deps = this.acc.checkInputDepsByKey.get(oldKey); if (deps) { this.acc.checkInputDepsByKey.delete(oldKey); this.acc.checkInputDepsByKey.set(newKey, deps); }
      const shas = this.acc.checkInputShaByKey.get(oldKey); if (shas) { this.acc.checkInputShaByKey.delete(oldKey); this.acc.checkInputShaByKey.set(newKey, shas); }
      if (this.acc.inheritedKeys.delete(oldKey)) this.acc.inheritedKeys.add(newKey);
      if (this.acc.independentCheckKeys.delete(oldKey)) this.acc.independentCheckKeys.add(newKey);
    }
    this.acc.checksByKey.set(newKey, cur);
  }

  seed(inheritedChecks: readonly VerificationCheckItem[]): void {
    const seedCounts = new Map<string, number>();
    for (const seed of inheritedChecks) { const id = seed.id.trim(); if (!id) continue; const bk = checkCompositeKey(id, normArtPath(seed.artifactPath) || undefined); seedCounts.set(bk, (seedCounts.get(bk) ?? 0) + 1); }
    for (const seed of inheritedChecks) {
      const id = seed.id.trim(); if (!id) continue;
      const artPath = normArtPath(seed.artifactPath) || undefined, baseKey = checkCompositeKey(id, artPath), tag = checkObsTag(seed);
      const key = (seedCounts.get(baseKey) ?? 0) > 1 && tag ? `${baseKey}@${tag}` : baseKey;
      this.acc.checksByKey.set(key, { ...seed, id, ...(artPath ? { artifactPath: artPath } : {}) }); this.acc.inheritedKeys.add(key);
      if (id === "independent_verify" || isIndependentVerifierId(seed.verifierId, this.independentRoles)) this.acc.independentCheckKeys.add(key);
      if (artPath && seed.artifactSha256) this.acc.latestShaByPath.set(artPath, seed.artifactSha256);
      if (seed.inputDigests) {
        this.recordInputDigests(key, artPath, seed.inputDigests);
        for (const [rawP, sha] of Object.entries(seed.inputDigests)) { const p = normArtPath(rawP); if (p && sha && !this.acc.latestShaByPath.has(p)) this.acc.latestShaByPath.set(p, sha); }
      }
    }
  }

  private applyDeletions(deletedFiles: readonly string[]): void {
    for (const rawDel of deletedFiles) {
      const delPath = normArtPath(rawDel); if (!delPath) continue;
      this.acc.deliverablesByPath.delete(delPath); this.acc.inspectedByPath.delete(delPath); this.acc.latestShaByPath.delete(delPath);
      for (const [k, item] of this.acc.checksByKey.entries()) {
        if (normArtPath(item.artifactPath) === delPath) this.acc.checksByKey.set(k, copyPendingMeta(item, "stale: artifact deleted", item.artifactPath));
        else if (item.status === "passed" && (this.acc.checkInputDepsByKey.get(k)?.has(delPath) || (item.inputDigests && delPath in item.inputDigests))) {
          this.acc.checksByKey.set(k, { ...item, status: "pending", detail: `stale: input "${delPath}" deleted` });
        }
      }
    }
  }

  private applyArtifacts(artifacts: readonly ArtifactRecord[]): Set<string> {
    const updatedPaths = new Map<string, { prevSha?: string; nextSha: string }>(), mutated = new Set<string>();
    for (const art of artifacts) {
      const artPath = normArtPath(art.path), prevSha = this.acc.latestShaByPath.get(artPath);
      if (art.role !== "inspected") { this.acc.deliverablesByPath.set(artPath, { ...art, path: artPath }); mutated.add(artPath); }
      else this.acc.inspectedByPath.set(artPath, { ...art, path: artPath });
      if (prevSha && prevSha !== art.sha256) updatedPaths.set(artPath, { prevSha, nextSha: art.sha256 });
      this.acc.latestShaByPath.set(artPath, art.sha256);
    }
    for (const [changedPath, { prevSha, nextSha }] of updatedPaths.entries()) {
      for (const [k, item] of this.acc.checksByKey.entries()) {
        if (normArtPath(item.artifactPath) === changedPath && item.artifactSha256 && item.artifactSha256 !== nextSha) {
          if (item.status === "passed" || item.status === "failed") {
            const pre = item.status === "failed" ? "stale: artifact updated after failed check" : "stale: artifact updated";
            this.acc.checksByKey.set(k, { ...item, status: "pending", artifactSha256: nextSha, detail: `${pre} (${prevSha?.slice(0, 8) ?? "?"} -> ${nextSha.slice(0, 8)})` });
          }
          continue;
        }
        if (item.status === "passed" && (this.acc.checkInputDepsByKey.get(k)?.has(changedPath) || Boolean(item.inputDigests && changedPath in item.inputDigests))) {
          const expSha = this.acc.checkInputShaByKey.get(k)?.get(changedPath) ?? item.inputDigests?.[changedPath] ?? prevSha;
          if (!expSha || expSha !== nextSha) this.acc.checksByKey.set(k, { ...item, status: "pending", detail: `stale: input "${changedPath}" updated (${(expSha ?? prevSha)?.slice(0, 8) ?? "?"} -> ${nextSha.slice(0, 8)})` });
        }
      }
    }
    return mutated;
  }

  private applyConsultations(consults: readonly ConsultationRecord[]): void {
    for (let ci = 0; ci < consults.length; ci++) {
      const c = consults[ci]!, srcSig = consultSourceSig(c);
      if (consults.slice(ci + 1).some((l) => l.targetRole === c.targetRole && l.verdict === "ready" && (!srcSig || consultSourceSig(l) === srcSig) && !l.uncoveredItems?.length && !l.verificationChecks?.some((x) => x.status !== "passed"))) continue;
      for (const cc of c.verificationChecks ?? []) {
        const cid = cc.id.trim(); if (cc.status === "passed" || !cid) continue;
        const cPath = normArtPath(cc.artifactPath) || undefined, cTag = checkObsTag({ scenario: cc.scenario, verifierId: cc.verifierId ?? c.targetRole });
        const cKey = cTag ? `${checkCompositeKey(cid, cPath)}@${cTag}` : checkCompositeKey(cid, cPath);
        this.acc.checksByKey.set(cKey, { ...cc, id: cid, ...(cPath ? { artifactPath: cPath } : {}), verifierId: cc.verifierId ?? c.targetRole });
        if (isIndependentVerifierId(c.targetRole, this.independentRoles)) this.acc.independentCheckKeys.add(cKey);
      }
      for (const rawGap of c.uncoveredItems ?? []) {
        const gap = rawGap.trim(), gk = normScopeItem(gap);
        const passed = [...this.acc.checksByKey.values()].some((x) => x.status === "passed" && (normCheckId(x.id) === normCheckId(gap) || (x.label && normCheckId(x.label) === normCheckId(gap))));
        if (gap && !this.acc.legacyPendingMap.has(gk) && !passed) this.acc.legacyPendingMap.set(gk, gap);
      }
    }
  }

  private collectVerifiedPaths(env: HandoffEnvelope, mutated: ReadonlySet<string>): Map<string, string> {
    const verifiedNow = new Map<string, string>();
    if (isIndependentEnv(env, this.independentRoles)) {
      for (const a of env.artifacts ?? []) { const p = normArtPath(a.path); if (a.role === "inspected" && p && !mutated.has(p) && a.sha256 === this.acc.latestShaByPath.get(p)) verifiedNow.set(p, env.fromRole); }
      if (isGateEnvelope(env) || (env.verificationEvidence?.length && (env.artifacts ?? []).length === 0)) for (const [p] of this.acc.deliverablesByPath) if (!mutated.has(p)) verifiedNow.set(p, env.fromRole);
    }
    for (const c of env.consultations ?? []) {
      if (c.verdict !== "ready" || c.uncoveredItems?.length || (c.verificationChecks ?? []).some((x) => x.status !== "passed")) continue;
      for (const sa of c.sourceArtifacts ?? []) { const p = normArtPath(sa.path); if (p && sa.sha256 === this.acc.latestShaByPath.get(p)) verifiedNow.set(p, c.targetRole); }
    }
    return verifiedNow;
  }

  private applyIndependentReverify(env: HandoffEnvelope, mutated: ReadonlySet<string>): void {
    if (env.verdict !== "ready" || (env.verificationScope?.checks ?? []).some((x) => x.status === "failed")) return;
    const verifiedNow = this.collectVerifiedPaths(env, mutated);
    if (verifiedNow.size === 0) return;
    for (const [ck, item] of this.acc.checksByKey.entries()) {
      const p = item.artifactPath ? normArtPath(item.artifactPath) : "";
      const verifier = item.id === "independent_verify" && item.status === "pending" && p ? verifiedNow.get(p) : undefined;
      if (verifier) this.acc.checksByKey.set(ck, { ...item, status: "passed", artifactSha256: this.acc.latestShaByPath.get(p) ?? item.artifactSha256, verifierId: verifier, detail: `re-verified by ${verifier}` });
    }
  }

  private applySupersedes(rawCheck: VerificationCheckItem, inferredPath: string | undefined, baseKey: string, envIsIndep: boolean): void {
    const supRaw = rawCheck.supersedesCheckId?.trim(); if (!supRaw) return;
    const supBase = checkCompositeKey(supRaw, inferredPath), reqScen = normCheckId(rawCheck.scenario ?? "");
    for (const [k, v] of [...this.acc.checksByKey.entries()]) {
      const vPath = normArtPath(v.artifactPath) || undefined, vBase = checkCompositeKey(v.id, vPath);
      if (inferredPath && vPath && vPath !== inferredPath && !supRaw.includes(vPath)) continue;
      if (k !== supRaw && vBase !== supBase && vBase !== baseKey && normCheckId(v.id) !== normCheckId(supRaw)) continue;
      const vScen = normCheckId(v.scenario ?? "");
      if ((reqScen && vScen && reqScen !== vScen && !normCheckId(supRaw).includes(vScen)) || this.isProtected(envIsIndep, k, v)) continue;
      this.acc.checksByKey.delete(k); this.acc.checkInputDepsByKey.delete(k); this.acc.checkInputShaByKey.delete(k); this.acc.inheritedKeys.delete(k); this.acc.independentCheckKeys.delete(k);
    }
  }

  private isSelfClearBlocked(rawCheck: VerificationCheckItem, matching: Array<[string, VerificationCheckItem]>, envIsIndep: boolean, inferredPath: string | undefined, mutated: ReadonlySet<string>): boolean {
    if (rawCheck.status !== "passed" || envIsIndep) return false;
    return matching.some(([mk, cand]) =>
      cand.id === "independent_verify" || ((this.acc.independentCheckKeys.has(mk) || isIndependentVerifierId(cand.verifierId, this.independentRoles)) && (cand.status !== "passed" || Boolean(inferredPath && mutated.has(inferredPath)))),
    );
  }
  private resolveTargetSlot(
    rawCheck: VerificationCheckItem, id: string, inferredPath: string | undefined, baseKey: string, obsTag: string,
    envIsIndep: boolean, mutated: ReadonlySet<string>, writtenThisEnv: Set<string>, envCheckIdx: number,
  ): { targetKey: string; prev?: VerificationCheckItem } {
    const matching = [...this.acc.checksByKey.entries()].filter(([, v]) => inferredPath ? checkCompositeKey(v.id, normArtPath(v.artifactPath) || undefined) === baseKey : normCheckId(v.id) === normCheckId(id));
    if (matching.length === 0) return { targetKey: baseKey };
    const blocked = this.isSelfClearBlocked(rawCheck, matching, envIsIndep, inferredPath, mutated);
    const sameObs = !blocked && obsTag ? matching.find(([mk, v]) => !writtenThisEnv.has(mk) && !this.isProtected(envIsIndep, mk, v) && checkObsTag(v) === obsTag) : undefined;
    if (sameObs) return { targetKey: sameObs[0], prev: sameObs[1] };
    if (!blocked && matching.length === 1 && !writtenThisEnv.has(matching[0]![0]) && (this.acc.inheritedKeys.has(matching[0]![0]) || matching[0]![1].status === "pending")) {
      this.acc.inheritedKeys.delete(matching[0]![0]); return { targetKey: matching[0]![0], prev: matching[0]![1] };
    }
    if (!blocked && this.acc.inheritedKeys.size > 0 && matching.every(([k]) => this.acc.inheritedKeys.has(k)) && rawCheck.status === "passed") {
      const reqScen = normCheckId(rawCheck.scenario ?? "");
      const hit = matching.find(([, v]) => v.status !== "passed" && (!reqScen || !v.scenario || normCheckId(v.scenario) === reqScen)) ?? matching[0]!;
      this.acc.inheritedKeys.delete(hit[0]); return { targetKey: hit[0], prev: hit[1] };
    }
    for (const [mk, mv] of matching) {
      const sk = `${baseKey}@${checkObsTag(mv) || "prior"}`;
      if (mk === baseKey && sk !== mk) { this.rekeySlot(mk, sk); if (writtenThisEnv.delete(mk)) writtenThisEnv.add(sk); }
    }
    const candKey = obsTag ? `${baseKey}@${obsTag}` : `${baseKey}@${this.acc.checksByKey.size + 1}`;
    const targetKey = writtenThisEnv.has(candKey) || this.acc.checksByKey.has(candKey) ? `${candKey}#${envCheckIdx}` : candKey;
    return { targetKey, prev: this.acc.checksByKey.get(targetKey) };
  }

  private findStaleInput(rawCheck: VerificationCheckItem): string | undefined {
    if (rawCheck.status !== "passed" || !rawCheck.inputDigests) return undefined;
    for (const [rawP, expInSha] of Object.entries(rawCheck.inputDigests)) {
      const p = normArtPath(rawP), curInSha = p ? this.acc.latestShaByPath.get(p) : undefined;
      if (p && expInSha && curInSha && expInSha !== curInSha) return `stale: input "${p}" sha ${expInSha.slice(0, 8)} != current ${curInSha.slice(0, 8)}`;
    }
    return undefined;
  }
  private buildMergedCheck(rawCheck: VerificationCheckItem, prev: VerificationCheckItem | undefined, id: string, artPath: string | undefined, effVerifierId: string | undefined, mergedInputDigests: Record<string, string>): VerificationCheckItem {
    const liveSha = artPath ? this.acc.latestShaByPath.get(artPath) : undefined, effSha = rawCheck.artifactSha256?.trim() || liveSha || prev?.artifactSha256;
    const isStalePass = Boolean(rawCheck.status === "passed" && artPath && liveSha && effSha && effSha !== liveSha);
    const isMissingTargetPass = Boolean(rawCheck.status === "passed" && artPath && !liveSha && !rawCheck.artifactSha256?.trim());
    const staleInputDetail = this.findStaleInput(rawCheck);
    const nextStatus = isStalePass || isMissingTargetPass || staleInputDetail ? "pending" : rawCheck.status;
    const nextDetail = isStalePass ? `stale: receipt sha ${effSha!.slice(0, 8)} != current ${liveSha!.slice(0, 8)}` : isMissingTargetPass ? "stale: artifact missing or unverified" : staleInputDetail ?? (rawCheck.detail?.trim() || undefined);
    const item: VerificationCheckItem = { id: prev?.id ?? id, status: nextStatus };
    if (artPath) item.artifactPath = artPath;
    const finalSha = isMissingTargetPass ? undefined : (isStalePass ? liveSha : effSha);
    if (finalSha) item.artifactSha256 = finalSha;
    if (nextDetail) item.detail = nextDetail;
    if (Object.keys(mergedInputDigests).length > 0) item.inputDigests = mergedInputDigests;
    assignOptionalCheckMeta(item, rawCheck, prev, effVerifierId);
    return item;
  }

  private resolveInferredPath(id: string, explicitPath?: string): string | undefined {
    if (explicitPath) {
      const unpathed = this.acc.checksByKey.get(normCheckId(id));
      if (unpathed && !unpathed.artifactPath && ![...this.acc.checksByKey.entries()].some(([k, v]) => k !== normCheckId(id) && normCheckId(v.id) === normCheckId(id))) {
        this.rekeySlot(normCheckId(id), checkCompositeKey(id, explicitPath), { ...unpathed, artifactPath: explicitPath });
      }
      return explicitPath;
    }
    const uniq = [...new Set([...this.acc.checksByKey.values()].filter((v) => normCheckId(v.id) === normCheckId(id) && v.artifactPath).map((v) => normArtPath(v.artifactPath)))].filter(Boolean);
    return uniq.length === 1 ? uniq[0] : undefined;
  }
  private applyScopeCheck(env: HandoffEnvelope, rawCheck: VerificationCheckItem, envInspectedMap: Record<string, string>, envIsIndep: boolean, mutated: ReadonlySet<string>, writtenThisEnv: Set<string>, envCheckIdx: number): void {
    const id = rawCheck.id.trim(); if (!id) return;
    const inferredPath = this.resolveInferredPath(id, normArtPath(rawCheck.artifactPath) || undefined);
    const baseKey = checkCompositeKey(id, inferredPath), rawVerifierId = rawCheck.verifierId?.trim();
    const nodeTag = env.nodeId?.trim();
    const scopedDefault = envIsIndep && nodeTag && env.fromRole && nodeTag !== env.fromRole && !nodeTag.startsWith(`${env.fromRole}__`)
      ? `${env.fromRole}__${nodeTag}` : (nodeTag || env.fromRole || undefined);
    const effVerifierId = (!envIsIndep && rawVerifierId && isIndependentVerifierId(rawVerifierId, this.independentRoles))
      ? (nodeTag || env.fromRole || undefined) : (rawVerifierId || scopedDefault);
    this.applySupersedes(rawCheck, inferredPath, baseKey, envIsIndep);
    const { targetKey, prev } = this.resolveTargetSlot(rawCheck, id, inferredPath, baseKey, checkObsTag({ scenario: rawCheck.scenario, verifierId: effVerifierId }), envIsIndep, mutated, writtenThisEnv, envCheckIdx);
    writtenThisEnv.add(targetKey);
    if (envIsIndep) this.acc.independentCheckKeys.add(targetKey);
    const artPath = inferredPath || (prev?.artifactPath ? normArtPath(prev.artifactPath) : undefined);
    const mergedInputDigests: Record<string, string> = { ...(prev?.inputDigests ?? {}) };
    for (const [p, sha] of Object.entries(envInspectedMap)) if (p !== artPath) mergedInputDigests[p] = sha;
    for (const [rawP, sha] of Object.entries(rawCheck.inputDigests ?? {})) { const p = normArtPath(rawP); if (p && p !== artPath && sha) mergedInputDigests[p] = sha; }
    if (Object.keys(mergedInputDigests).length > 0) this.recordInputDigests(targetKey, artPath, mergedInputDigests);
    const nextItem = this.buildMergedCheck(rawCheck, prev, id, artPath, effVerifierId, mergedInputDigests);
    this.acc.checksByKey.set(targetKey, nextItem);
    if (nextItem.status === "passed" && ![...this.acc.checksByKey.values()].some((c) => normCheckId(c.id) === normCheckId(id) && c.status !== "passed")) {
      this.acc.legacyPendingMap.delete(normScopeItem(id));
      if (nextItem.label) this.acc.legacyPendingMap.delete(normScopeItem(nextItem.label));
    }
  }

  private applyLegacyScope(scope: VerificationScope, envIsIndep: boolean): void {
    for (const raw of scope.checked ?? []) {
      const item = raw.trim(); if (!item) continue;
      const key = normScopeItem(item);
      if (!this.acc.legacyCheckedMap.has(key)) this.acc.legacyCheckedMap.set(key, item);
      this.acc.legacyPendingMap.delete(key);
      for (const [ck, existing] of this.acc.checksByKey.entries()) {
        if (existing.source === "legacy" && existing.status === "pending" && !existing.detail?.startsWith("stale:") && normCheckId(existing.id) === normCheckId(item) && !this.isProtected(envIsIndep, ck, existing)) {
          this.acc.checksByKey.set(ck, { ...existing, status: "passed", detail: undefined });
        }
      }
    }
    for (const raw of [...(scope.unchecked ?? []), ...(scope.environmentGaps ?? [])]) {
      const item = raw.trim(); if (!item) continue;
      const key = normScopeItem(item);
      if (![...this.acc.checksByKey.values()].some((c) => normCheckId(c.id) === normCheckId(item)) && !this.acc.legacyPendingMap.has(key)) this.acc.legacyPendingMap.set(key, item);
    }
  }

  applyEnvelope(env: HandoffEnvelope): void {
    this.applyDeletions(env.deletedFiles ?? []);
    const mutated = this.applyArtifacts(env.artifacts ?? []);
    this.applyConsultations(env.consultations ?? []);
    this.applyIndependentReverify(env, mutated);
    if (!env.verificationScope) return;
    const envInspectedMap: Record<string, string> = {};
    for (const a of env.artifacts ?? []) if (a.role === "inspected") { const p = normArtPath(a.path); if (p) envInspectedMap[p] = a.sha256; }
    const writtenThisEnv = new Set<string>(), envIsIndep = isIndependentEnv(env, this.independentRoles);
    let idx = 0;
    for (const rawCheck of env.verificationScope.checks ?? []) this.applyScopeCheck(env, rawCheck, envInspectedMap, envIsIndep, mutated, writtenThisEnv, ++idx);
    this.applyLegacyScope(env.verificationScope, envIsIndep);
  }

  verifyLiveInputs(cwd: string, target?: PublishedTarget | null): void {
    for (const [k, item] of this.acc.checksByKey.entries()) {
      if (item.status !== "passed" || !item.inputDigests) continue;
      for (const [rawP, expSha] of Object.entries(item.inputDigests)) {
        const p = normArtPath(rawP); if (!p || !expSha) continue;
        const live = verifyPublishedArtifact(cwd, p, { sha256: expSha }, target);
        if (!live.ok) {
          const loc = target?.mergedRef ? "in preview" : "on disk";
          this.acc.checksByKey.set(k, { ...item, status: "pending", detail: `stale: input "${p}" ${live.reason === "missing" ? `missing ${loc}` : `changed ${loc} (${live.reason})`}` });
          break;
        }
      }
    }
  }

  project(): AggregatedVerificationLedger {
    const allChecks = [...this.acc.checksByKey.values()], openChecks = allChecks.filter((c) => c.status !== "passed"), failedChecks = allChecks.filter((c) => c.status === "failed");
    const checkedList = [...allChecks.filter((c) => c.status === "passed").map((c) => (c.label && c.label !== c.id ? `${c.id}: ${c.label}` : c.id)), ...this.acc.legacyCheckedMap.values()];
    const pendingList = [...openChecks.map(formatOpenCheckLabel), ...this.acc.legacyPendingMap.values()];
    const deliverables = [...this.acc.deliverablesByPath.values()].sort((a, b) => a.path.localeCompare(b.path)), inspected = [...this.acc.inspectedByPath.values()].sort((a, b) => a.path.localeCompare(b.path));
    const trackedMap = new Map<string, ArtifactRecord>();
    for (const c of allChecks) for (const [p, sha] of Object.entries(c.inputDigests ?? {})) { const np = normArtPath(p); if (np && sha && !trackedMap.has(np)) trackedMap.set(np, { path: np, sha256: sha, byteSize: 0, role: "inspected" }); }
    for (const a of [...inspected, ...deliverables]) trackedMap.set(a.path, a);
    const checkInputDeps: Record<string, string[]> = {};
    for (const [k, s] of this.acc.checkInputDepsByKey.entries()) if (s.size > 0) checkInputDeps[k] = [...s].sort();
    return {
      checked: [...new Set(checkedList)], pending: [...new Set(pendingList)], checks: allChecks, openChecks, failedChecks,
      sourceArtifacts: deliverables.length > 0 ? deliverables : inspected, inspectedArtifacts: inspected,
      trackedArtifacts: [...trackedMap.values()].sort((a, b) => a.path.localeCompare(b.path)), ...(Object.keys(checkInputDeps).length > 0 ? { checkInputDeps } : {}),
    };
  }
}

export function aggregatePendingVerification(
  envelopes: readonly (HandoffEnvelope | null | undefined)[],
  options?: { inheritedChecks?: readonly VerificationCheckItem[]; cwd?: string; target?: PublishedTarget | null; independentRoles?: ReadonlySet<string> },
): AggregatedVerificationLedger {
  const builder = new VerificationLedgerBuilder(options?.independentRoles);
  builder.seed(options?.inheritedChecks ?? []);
  for (const env of envelopes) if (env) builder.applyEnvelope(env);
  if (options?.cwd) builder.verifyLiveInputs(options.cwd, options.target);
  return builder.project();
}

function buildPassedSeed(
  c: VerificationCheckItem, artPath: string | undefined, ownDrifted: boolean, live: LiveArtifactState | undefined, driftedDep: LiveArtifactState | undefined,
): VerificationCheckItem {
  if (!(ownDrifted && live) && !driftedDep) return { ...c, ...(artPath ? { artifactPath: artPath } : {}) };
  const refLive = ownDrifted && live ? live : driftedDep!, expInSha = !ownDrifted ? c.inputDigests?.[normArtPath(refLive.path)] : undefined;
  const prevShort = ((ownDrifted ? c.artifactSha256 : expInSha) ?? refLive.expectedSha256).slice(0, 8), subj = ownDrifted ? "artifact" : `input "${refLive.path}"`;
  const detail = refLive.integrity === "missing" ? `stale: ${subj} missing on disk` : `stale: ${subj} changed between sessions (${prevShort} -> ${refLive.currentSha256?.slice(0, 8) ?? "unavailable"})`;
  return copyPendingMeta(c, detail, artPath, live?.currentSha256 ?? undefined);
}

function buildSeedForCheck(
  c: VerificationCheckItem, key: string, baseKey: string, artPath: string | undefined,
  ledger: AggregatedVerificationLedger, liveByPath: ReadonlyMap<string, LiveArtifactState>, inspectedPaths: readonly string[],
): VerificationCheckItem {
  const live = artPath ? liveByPath.get(artPath) : undefined;
  const ownDrifted = Boolean(live && (live.integrity !== "unchanged" || (live.currentSha256 && c.artifactSha256 && live.currentSha256 !== c.artifactSha256)));
  const depPaths = ledger.checkInputDeps?.[key] ?? ledger.checkInputDeps?.[baseKey] ?? (c.inputDigests ? Object.keys(c.inputDigests) : (artPath ? [] : inspectedPaths));
  const driftedDep = depPaths.map((p) => {
    const lp = liveByPath.get(normArtPath(p)); if (!lp) return undefined;
    const expDepSha = c.inputDigests?.[normArtPath(p)] ?? lp.expectedSha256;
    return lp.integrity !== "unchanged" || (lp.currentSha256 && expDepSha && lp.currentSha256 !== expDepSha) ? lp : undefined;
  }).find(Boolean);
  if (c.status === "passed") return buildPassedSeed(c, artPath, ownDrifted, live, driftedDep);
  const nextOpen: VerificationCheckItem = { ...c, ...(artPath ? { artifactPath: artPath } : {}) };
  if (live?.integrity === "modified" && live.currentSha256) nextOpen.artifactSha256 = live.currentSha256;
  else if (live?.integrity === "missing") { delete nextOpen.artifactSha256; nextOpen.detail = nextOpen.detail ? `${nextOpen.detail}; artifact missing on disk` : "stale: artifact missing on disk"; }
  return nextOpen;
}

function appendFallbackSeeds(
  byKey: Map<string, VerificationCheckItem>, ledger: AggregatedVerificationLedger,
  defaultArt: ArtifactRecord | undefined, liveArtifacts: readonly LiveArtifactState[] | undefined, liveByPath: ReadonlyMap<string, LiveArtifactState>,
): void {
  if (ledger.checks.length === 0 && ledger.checked.length > 0 && liveArtifacts?.some((a) => a.integrity !== "unchanged")) {
    const driftedList = liveArtifacts.filter((a) => a.integrity !== "unchanged").map((a) => a.path).join(", ");
    for (const label of ledger.checked) {
      const key = checkCompositeKey(label, defaultArt?.path);
      if (!byKey.has(key)) byKey.set(key, { id: label, status: "pending", source: "structured", ...(defaultArt?.path ? { artifactPath: normArtPath(defaultArt.path) } : {}), detail: `stale: artifact changed (${driftedList})` });
    }
  }
  for (const label of ledger.pending) {
    if (ledger.openChecks.some((c) => formatOpenCheckLabel(c) === label)) continue;
    const artPath = defaultArt?.path ? normArtPath(defaultArt.path) : undefined, key = checkCompositeKey(label, artPath);
    if (byKey.has(key)) continue;
    const live = artPath ? liveByPath.get(artPath) : undefined;
    const sha = live?.integrity === "modified" ? (live.currentSha256 ?? defaultArt?.sha256) : live?.integrity === "missing" ? undefined : defaultArt?.sha256;
    const drifted = Boolean(live && live.integrity !== "unchanged");
    byKey.set(key, { id: label, status: "pending", source: drifted ? "structured" : "legacy", ...(artPath ? { artifactPath: artPath } : {}), ...(sha ? { artifactSha256: sha } : {}), ...(drifted ? { detail: live?.integrity === "missing" ? "stale: artifact missing on disk" : "stale: artifact changed between sessions" } : {}) });
  }
}

export function buildInheritedCheckSeeds(ledger: AggregatedVerificationLedger, liveArtifacts?: readonly LiveArtifactState[]): VerificationCheckItem[] {
  const byKey = new Map<string, VerificationCheckItem>(), liveByPath = new Map((liveArtifacts ?? []).map((a) => [normArtPath(a.path), a]));
  const defaultArt = ledger.sourceArtifacts.length === 1 ? ledger.sourceArtifacts[0] : undefined, inspectedPaths = ledger.inspectedArtifacts.map((a) => normArtPath(a.path));
  const baseCounts = new Map<string, number>();
  for (const c of ledger.checks) { const bKey = checkCompositeKey(c.id, normArtPath(c.artifactPath ?? defaultArt?.path) || undefined); baseCounts.set(bKey, (baseCounts.get(bKey) ?? 0) + 1); }
  for (let i = 0; i < ledger.checks.length; i++) {
    const c = ledger.checks[i]!, artPath = normArtPath(c.artifactPath ?? defaultArt?.path) || undefined;
    const baseKey = checkCompositeKey(c.id, artPath), tag = checkObsTag(c), key = (baseCounts.get(baseKey) ?? 0) > 1 ? `${baseKey}@${tag || i}` : baseKey;
    byKey.set(key, buildSeedForCheck(c, key, baseKey, artPath, ledger, liveByPath, inspectedPaths));
  }
  appendFallbackSeeds(byKey, ledger, defaultArt, liveArtifacts, liveByPath);
  return [...byKey.values()];
}
