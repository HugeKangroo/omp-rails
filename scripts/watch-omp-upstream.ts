import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const UPSTREAM_REPO = "can1357/oh-my-pi";
const BASELINE_PATH = path.resolve(import.meta.dir, "omp-host-baseline.json");

interface ImpactCategory {
  id: string;
  label: string;
  fileRe: RegExp;
  commitRe: RegExp;
}

const IMPACT_CATEGORIES: readonly ImpactCategory[] = [
  {
    id: "prompts",
    label: "提示词与语气（Prompts / Tone / Critical）",
    fileRe: /(?:^|\/)prompts\/system\/|system[-_]?prompt\.(?:md|ts|hbs)/i,
    commitRe: /\b(system.?prompt|critical|tone|personality|delegation|workflow|prompts\/system)\b/i,
  },
  {
    id: "extension_api",
    label: "扩展接口与钩子（Extension API / Hooks / pi.pi）",
    fileRe: /(?:^|\/)(?:extensibility|extensions|sdk|session|agent-session|index\.ts)/i,
    commitRe: /\b(extension|before_agent_start|createAgentSession|startAgent|pi\.pi|hook|plugin|rpc|session_)\b/i,
  },
  {
    id: "agents_tools_iso",
    label: "专员、工具与工作区隔离（Agents / Tools / ovnfs / iso）",
    fileRe: /(?:^|\/)(?:task\/|tools\/|ovnfs|crates\/iso|isolation|worktree|subagent)/i,
    commitRe: /\b(subagent|scout|reviewer|bundled.?agent|isReadOnlyAgent|discoverAgents|ovnfs|crates\/iso|isolation|worktree|tool\b|wait\b|ask\b)\b/i,
  },
  {
    id: "governance_settings",
    label: "治理路径、技能与配置（.omp / Skills / Settings / Memory）",
    fileRe: /(?:^|\/)(?:settings|config|skills?|autolearn|memory|approval|model-instructions)/i,
    commitRe: /\b(settings?|config|skill|autolearn|memory|mnemopi|approval|model-instructions|modelTags|modelRoles)\b/i,
  },
];

interface GhRelease {
  tag_name: string;
  name?: string;
  published_at?: string;
  html_url?: string;
  body?: string;
  prerelease?: boolean;
  draft?: boolean;
  assets?: Array<{ name: string; browser_download_url: string }>;
}

interface GhCompare {
  ahead_by: number;
  status?: string;
  html_url?: string;
  files?: Array<{ filename: string; status: string; additions?: number; deletions?: number }>;
  commits?: Array<{ sha: string; commit: { message: string } }>;
}

interface ProbeSummary {
  ompVersion: string;
  baselineVersion: string;
  requiredApisOk: number;
  requiredApisTotal: number;
  contractFailures: string[];
  optionalMissing: string[];
  matchedAnchors: string[];
  missingAnchors: string[];
  totalAnchors: number;
  drifts: string[];
}

function parseArgs(argv: readonly string[]) {
  let outPath = "";
  let jsonPath = "";
  let probeResultPath = "";
  let failOnRelease = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--out" && argv[i + 1]) outPath = argv[++i]!;
    else if (a === "--json" && argv[i + 1]) jsonPath = argv[++i]!;
    else if (a === "--probe-result" && argv[i + 1]) probeResultPath = argv[++i]!;
    else if (a === "--fail-on-release") failOnRelease = true;
  }
  return { outPath, jsonPath, probeResultPath, failOnRelease };
}

function resolveGithubToken(): string {
  const envTok = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
  if (envTok) return envTok;
  const gh = spawnSync("gh", ["auth", "token"], { encoding: "utf8" });
  return gh.status === 0 ? gh.stdout.trim() : "";
}

async function ghGet<T>(apiPath: string, token: string): Promise<T | null> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "omp-rails-upstream-watch",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`https://api.github.com${apiPath}`, { headers });
  if (!res.ok) return null;
  return (await res.json()) as T;
}

function normalizeVer(raw: string): string {
  return raw.trim().replace(/^omp\//i, "").replace(/^v/i, "");
}

function compareSemver(a: string, b: string): number {
  const pa = normalizeVer(a).split(/[.-]/).map((x) => Number(x));
  const pb = normalizeVer(b).split(/[.-]/).map((x) => Number(x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = Number.isFinite(pa[i]) ? pa[i]! : 0;
    const db = Number.isFinite(pb[i]) ? pb[i]! : 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function classifyCompare(cmp: GhCompare | null) {
  const files = cmp?.files ?? [];
  const commits = (cmp?.commits ?? [])
    .map((c) => ({ sha: c.sha.slice(0, 7), subject: (c.commit.message.split(/\r?\n/)[0] ?? "").trim() }))
    .filter((c) => c.subject && !/^Merge\b/i.test(c.subject));

  const buckets = IMPACT_CATEGORIES.map((cat) => ({
    id: cat.id,
    label: cat.label,
    files: files.filter((f) => cat.fileRe.test(f.filename)).map((f) => f.filename),
    commits: commits.filter((c) => cat.commitRe.test(c.subject)),
  }));
  return { totalCommits: commits.length, totalFiles: files.length, buckets };
}

function renderBucketsMarkdown(
  title: string,
  compareUrl: string | undefined,
  summary: ReturnType<typeof classifyCompare>,
): string[] {
  const lines = [`### ${title}`];
  if (compareUrl) lines.push(`对比链接：${compareUrl}（共 ${summary.totalCommits} 笔提交，${summary.totalFiles} 个文件变动）`);
  const nonEmpty = summary.buckets.filter((b) => b.files.length > 0 || b.commits.length > 0);
  if (!nonEmpty.length) {
    lines.push("- 未命中提示词、扩展 API、专员/隔离或治理相关变动。");
    return lines;
  }
  for (const b of nonEmpty) {
    lines.push(`- **${b.label}**（${b.files.length} 文件 / ${b.commits.length} 提交）`);
    if (b.files.length) {
      const shown = b.files.slice(0, 8).map((f) => `\`${f}\``).join(", ");
      lines.push(`  - 涉及文件：${shown}${b.files.length > 8 ? ` 等共 ${b.files.length} 个` : ""}`);
    }
    for (const c of b.commits.slice(0, 8)) {
      lines.push(`  - \`${c.sha}\` ${c.subject}`);
    }
    if (b.commits.length > 8) lines.push(`  - … 另有 ${b.commits.length - 8} 笔相关提交`);
  }
  return lines;
}

const opts = parseArgs(process.argv.slice(2));
const token = resolveGithubToken();

if (!existsSync(BASELINE_PATH)) {
  console.error(`Missing baseline file: ${BASELINE_PATH}`);
  process.exit(1);
}
const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as { ompVersion: string };
const baselineVer = normalizeVer(baseline.ompVersion);
const baselineTag = `v${baselineVer}`;

const latest = await ghGet<GhRelease>(`/repos/${UPSTREAM_REPO}/releases/latest`, token);
if (!latest?.tag_name) {
  console.error(`Failed to query latest release for ${UPSTREAM_REPO}`);
  process.exit(1);
}
const latestTag = latest.tag_name;
const latestVer = normalizeVer(latestTag);
const hasNewRelease = compareSemver(latestVer, baselineVer) > 0;
const linuxAsset = (latest.assets ?? []).find((a) => a.name === "omp-linux-x64")?.browser_download_url ?? "";

const recentReleases = (await ghGet<GhRelease[]>(`/repos/${UPSTREAM_REPO}/releases?per_page=10`, token)) ?? [];
const newerReleases = recentReleases
  .filter((r) => !r.draft && !r.prerelease && compareSemver(r.tag_name, baselineVer) > 0)
  .map((r) => ({ tag: r.tag_name, publishedAt: r.published_at ?? "", url: r.html_url ?? "" }));

const releaseCmp = hasNewRelease ? await ghGet<GhCompare>(`/repos/${UPSTREAM_REPO}/compare/${baselineTag}...${latestTag}`, token) : null;
const mainCmp = await ghGet<GhCompare>(`/repos/${UPSTREAM_REPO}/compare/${latestTag}...main`, token);

const releaseImpact = classifyCompare(releaseCmp);
const mainImpact = classifyCompare(mainCmp);

let probe: ProbeSummary | null = null;
if (opts.probeResultPath && existsSync(opts.probeResultPath)) {
  try { probe = JSON.parse(readFileSync(opts.probeResultPath, "utf8")) as ProbeSummary; } catch {}
}

const riskLevel = probe && (probe.contractFailures.length > 0 || probe.missingAnchors.length > 0)
  ? "HIGH（API 或提示词锚点失效）"
  : (probe && probe.drifts.some((d) => d.includes("systemPrompt") || d.includes("Bundled agent") || d.includes("isReadOnlyAgent"))
    ? "MEDIUM（提示词/专员/工具分类有变动）"
    : (releaseImpact.buckets.some((b) => b.id === "prompts" && (b.files.length > 0 || b.commits.length > 0))
      ? "MEDIUM（上游改动涉及提示词）"
      : "LOW（常规更新）"));

const fingerprintSeed = JSON.stringify({
  baselineTag,
  latestTag,
  probeVersion: probe?.ompVersion ?? "",
  missingAnchors: probe?.missingAnchors ?? [],
  contractFailures: probe?.contractFailures ?? [],
  drifts: probe?.drifts ?? [],
});
const fingerprint = createHash("sha256").update(fingerprintSeed).digest("hex").slice(0, 12);

const md: string[] = [
  `<!-- omp-watch-fp:${fingerprint} -->`,
  `# OMP 上游变动监控报告（基线 \`${baselineTag}\` → 最新 \`${latestTag}\`）`,
  "",
  `- **当前插件基线**：\`${baseline.ompVersion}\`（来自 \`scripts/omp-host-baseline.json\`）`,
  `- **上游最新版本**：[\`${latestTag}\`](${latest.html_url ?? `https://github.com/${UPSTREAM_REPO}/releases/tag/${latestTag}`})（发布于 ${latest.published_at ?? "unknown"}）`,
  `- **是否有新版本**：${hasNewRelease ? `是（落后 ${newerReleases.length} 个稳定版本：${newerReleases.map((r) => `\`${r.tag}\``).join("、")}）` : "否（已是最新稳定版）"}`,
  `- **风险等级**：**${riskLevel}**`,
  "",
];

if (probe) {
  md.push("## 1. 实机兼容性与 7/7 提示词锚点验证（`check:omp`）", "");
  md.push(`- **实测版本**：\`${probe.ompVersion}\``);
  md.push(`- **必填宿主 API**：${probe.requiredApisOk}/${probe.requiredApisTotal} OK${probe.contractFailures.length ? `（失败：${probe.contractFailures.join("; ")}）` : ""}`);
  md.push(`- **主会话提示词折叠锚点**：${probe.totalAnchors - probe.missingAnchors.length}/${probe.totalAnchors} OK${probe.missingAnchors.length ? `（**缺失：${probe.missingAnchors.join(", ")}**）` : ""}`);
  if (probe.drifts.length) {
    md.push("- **检测到的具体漂移**：");
    for (const d of probe.drifts.slice(0, 30)) {
      md.push(`  - ${d.replace(/\n/g, " ")}`);
    }
    if (probe.drifts.length > 30) md.push(`  - … 共 ${probe.drifts.length} 条漂移`);
  } else {
    md.push("- **零漂移**：API、导出键名、内置专员、工具分类与 7/7 提示词锚点均与基线完全一致。");
  }
  md.push("");
}

if (hasNewRelease) {
  md.push("## 2. 正式版本差异分析", "");
  md.push(...renderBucketsMarkdown(`${baselineTag} → ${latestTag}`, releaseCmp?.html_url, releaseImpact), "");
}

if ((mainCmp?.ahead_by ?? 0) > 0) {
  md.push(`## ${hasNewRelease ? "3" : "2"}. 上游 \`main\` 未发布预览（领先 \`${latestTag}\` ${mainCmp!.ahead_by} 笔提交）`, "");
  md.push(...renderBucketsMarkdown(`${latestTag} → main`, mainCmp?.html_url, mainImpact), "");
}

md.push(
  "## 后续处理命令",
  "```bash",
  "# 1. 本地升级 omp 后复核完整 API、导出、专员与 7/7 提示词锚点",
  "bun run check:omp -- --notes",
  "# 2. 若需核验最新全量 E2E（16 组真实 OMP RPC 发布门禁）",
  "bun run check:e2e",
  "# 3. 确认适配无误后刷新基线快照",
  "bun run check:omp -- --update",
  "```",
  "",
);

const report = md.join("\n");
console.log(report);

const jsonSummary = {
  baselineVersion: baselineVer,
  baselineTag,
  latestVersion: latestVer,
  latestTag,
  latestUrl: latest.html_url ?? "",
  publishedAt: latest.published_at ?? "",
  linuxAssetUrl: linuxAsset,
  hasNewRelease,
  newerReleases,
  mainAheadBy: mainCmp?.ahead_by ?? 0,
  riskLevel,
  fingerprint,
  probe,
};

if (opts.outPath) writeFileSync(opts.outPath, report, "utf8");
if (opts.jsonPath) writeFileSync(opts.jsonPath, JSON.stringify(jsonSummary, null, 2) + "\n", "utf8");

if (opts.failOnRelease && hasNewRelease) process.exit(2);
