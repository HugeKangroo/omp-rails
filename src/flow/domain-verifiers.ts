import type { SnapshotEntry } from "../core/fs.ts";
import type {
  ArtifactRecord, ConsultationRecord, HandoffVerdict, RoleSpec, VerificationScope, VerifiedFact,
} from "../core/types.ts";
import { verifyAlgoDeliverables } from "./algo-evidence.ts";
import {
  backupProtectedMediaBaselines, CREATIVE_MEDIA_EXT_RE, evaluateCreativeMediaIntegrity,
  hasOriginalMediaProtectionIntent, IMAGE_ARTIFACT_EXT_RE, MEDIA_DELIVERABLE_EXT_RE,
  verifyMediaDeliverableSpec, verifySampleMatchesVideo, verifyTextOnlyVisualConsultations,
  VIDEO_ARTIFACT_EXT_RE, VISUAL_ARTIFACT_EXT_RE,
} from "./media-check.ts";
import { verifyPpmDeliverableContent } from "./ppm-verifier.ts";

export {
  CREATIVE_MEDIA_EXT_RE, IMAGE_ARTIFACT_EXT_RE, verifySampleMatchesVideo,
  VIDEO_ARTIFACT_EXT_RE, VISUAL_ARTIFACT_EXT_RE,
};

export interface DomainStagePrepareContext {
  cwd: string;
  scopeText: string;
  baselineSnapshot: ReadonlyMap<string, SnapshotEntry> | null | undefined;
}

export interface DomainDeliverableContext {
  cwd: string;
  absPath: string;
  relPath: string;
  clause: string;
  criterion: string;
  scope?: VerificationScope;
}

export interface DomainPreHandoffContext {
  cwd: string;
  role: RoleSpec;
  verdict: HandoffVerdict;
  isConsultation?: boolean;
  after: ReadonlyMap<string, SnapshotEntry>;
  afterPaths: readonly string[];
  hasBaselineSnapshot: boolean;
  turnChangedSet: ReadonlySet<string>;
  explicitRelPaths: ReadonlySet<string>;
  mandateArtifacts: readonly ArtifactRecord[];
}

export interface DomainHandoffContext {
  cwd: string;
  role: RoleSpec;
  verdict: HandoffVerdict;
  isConsultation?: boolean;
  afterPaths: readonly string[];
  artifacts: readonly ArtifactRecord[];
  baselineSnapshot?: ReadonlyMap<string, SnapshotEntry> | null;
  turnChangedSet: ReadonlySet<string>;
  deletedSet: ReadonlySet<string>;
  explicitRelPaths: ReadonlySet<string>;
  mandateScopeText: string;
  summary: string;
  verifiedFacts: readonly VerifiedFact[];
  scope?: VerificationScope;
  consultations?: readonly ConsultationRecord[];
  visionCapable?: boolean | null;
  hasVisionConsultant?: boolean;
}

export interface DomainVerifier {
  readonly id: string;
  /** Optional stage-entry preparation (must fast-skip in O(1) when domain does not apply). */
  prepareStage?(ctx: DomainStagePrepareContext): void;
  /** Optional early handoff domain gate run before artifact/evidence indexing. */
  matchesPreHandoff?(ctx: DomainPreHandoffContext): boolean;
  verifyPreHandoff?(ctx: DomainPreHandoffContext): void;
  /** Optional per-deliverable content verifier invoked for matching acceptance file paths. */
  matchesDeliverable?(relPath: string): boolean;
  verifyDeliverable?(ctx: DomainDeliverableContext): void;
  /** Optional post-evidence handoff verifier returning non-blocking openRisks or throwing on hard violations. */
  matchesHandoff?(ctx: DomainHandoffContext): boolean;
  verifyHandoff?(ctx: DomainHandoffContext): readonly string[] | void;
}

export const ppmDeliverableVerifier: DomainVerifier = {
  id: "ppm-image",
  matchesDeliverable: (relPath) => relPath.toLowerCase().endsWith(".ppm"),
  verifyDeliverable: (ctx) => {
    verifyPpmDeliverableContent(ctx.absPath, ctx.relPath, ctx.clause, ctx.criterion);
  },
};

export const algoDomainVerifier: DomainVerifier = {
  id: "algo-experiments",
  matchesPreHandoff: (ctx) =>
    ctx.verdict === "ready" && !ctx.isConsultation && Boolean(ctx.role.exit.requireAlgoDeliverables),
  verifyPreHandoff: (ctx) => {
    const mandateMetricsSet = new Set(
      ctx.mandateArtifacts
        .filter((a) => (a.role === "metrics" || a.role === "changed") && ctx.after.get(a.path)?.sha256 === a.sha256)
        .map((a) => a.path),
    );
    verifyAlgoDeliverables({
      roleId: ctx.role.id,
      resolvedCwd: ctx.cwd,
      after: ctx.after,
      afterPaths: ctx.afterPaths,
      hasBaselineSnapshot: ctx.hasBaselineSnapshot,
      turnChangedSet: ctx.turnChangedSet,
      mandateMetricsSet,
      explicitRelPaths: ctx.explicitRelPaths,
    });
  },
};

export const mediaDomainVerifier: DomainVerifier = {
  id: "creative-media",
  prepareStage: (ctx) => {
    if (!ctx.baselineSnapshot || !hasOriginalMediaProtectionIntent(ctx.scopeText)) return;
    backupProtectedMediaBaselines(ctx.cwd, ctx.scopeText, ctx.baselineSnapshot);
  },
  matchesDeliverable: (relPath) => MEDIA_DELIVERABLE_EXT_RE.test(relPath),
  verifyDeliverable: (ctx) => {
    verifyMediaDeliverableSpec(ctx.absPath, ctx.relPath, ctx.clause, ctx.criterion, ctx.scope);
  },
  matchesHandoff: (ctx) => {
    const needsVisionCheck = ctx.verdict === "ready"
      && !ctx.isConsultation
      && ctx.visionCapable === false
      && ctx.hasVisionConsultant === true;
    if (needsVisionCheck) return true;
    for (const p of ctx.turnChangedSet) if (CREATIVE_MEDIA_EXT_RE.test(p)) return true;
    for (const p of ctx.deletedSet) if (CREATIVE_MEDIA_EXT_RE.test(p)) return true;
    return false;
  },
  verifyHandoff: (ctx) => {
    if (ctx.verdict === "ready" && !ctx.isConsultation && ctx.visionCapable === false && ctx.hasVisionConsultant === true) {
      verifyTextOnlyVisualConsultations({
        cwd: ctx.cwd,
        roleId: ctx.role.id,
        artifacts: ctx.artifacts,
        consultations: ctx.consultations,
        baselineSnapshot: ctx.baselineSnapshot,
        explicitRelPaths: ctx.explicitRelPaths,
        afterPaths: ctx.afterPaths,
        mandateScopeText: ctx.mandateScopeText,
        summary: ctx.summary,
        verifiedFacts: ctx.verifiedFacts,
        scope: ctx.scope,
      });
    }
    const touchesMediaPath = [...ctx.turnChangedSet, ...ctx.deletedSet].some((p) => CREATIVE_MEDIA_EXT_RE.test(p));
    if (!touchesMediaPath) return [];
    return evaluateCreativeMediaIntegrity({
      cwd: ctx.cwd,
      verdict: ctx.verdict,
      isConsultation: ctx.isConsultation,
      mandateScopeText: ctx.mandateScopeText,
      baselineSnapshot: ctx.baselineSnapshot,
      turnChangedSet: ctx.turnChangedSet,
      deletedSet: ctx.deletedSet,
    });
  },
};

export const DEFAULT_DOMAIN_VERIFIERS: readonly DomainVerifier[] = [
  ppmDeliverableVerifier,
  algoDomainVerifier,
  mediaDomainVerifier,
];

export function runDomainStagePrepare(
  ctx: DomainStagePrepareContext,
  verifiers: readonly DomainVerifier[] = DEFAULT_DOMAIN_VERIFIERS,
): void {
  for (const v of verifiers) v.prepareStage?.(ctx);
}

export function runDomainPreHandoffVerifiers(
  ctx: DomainPreHandoffContext,
  verifiers: readonly DomainVerifier[] = DEFAULT_DOMAIN_VERIFIERS,
): void {
  for (const v of verifiers) {
    if (v.verifyPreHandoff && (!v.matchesPreHandoff || v.matchesPreHandoff(ctx))) {
      v.verifyPreHandoff(ctx);
    }
  }
}

export function runDomainDeliverableVerifiers(
  ctx: DomainDeliverableContext,
  verifiers: readonly DomainVerifier[] = DEFAULT_DOMAIN_VERIFIERS,
): void {
  for (const v of verifiers) {
    if (v.verifyDeliverable && (!v.matchesDeliverable || v.matchesDeliverable(ctx.relPath))) {
      v.verifyDeliverable(ctx);
    }
  }
}

export function runDomainHandoffVerifiers(
  ctx: DomainHandoffContext,
  verifiers: readonly DomainVerifier[] = DEFAULT_DOMAIN_VERIFIERS,
): string[] {
  const risks: string[] = [];
  for (const v of verifiers) {
    if (v.verifyHandoff && (!v.matchesHandoff || v.matchesHandoff(ctx))) {
      const out = v.verifyHandoff(ctx);
      if (out?.length) risks.push(...out);
    }
  }
  return risks;
}
