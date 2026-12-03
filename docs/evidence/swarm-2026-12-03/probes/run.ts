import { run, finish } from "./common.ts";
import { graph } from "./graph-probe.ts";
import { preset } from "./graph-preset.ts";
import { recovery } from "./recovery.ts";
import { toolChain } from "./tool-chain.ts";

for (const mode of ["all", "any", "gated", "skip", "noskip", "anySlowSummary"] as const)
  await run("graph/" + mode, f => graph(f, mode));
for (const mode of ["preset", "explicit", "presetPlain"] as const)
  await run("metrics/" + mode, f => preset(f, mode));
for (const mode of ["multi", "wait-multi", "block-multi", "erase", "wait-multi-whole", "wait-multi-whole-noretry"] as const)
  await run("executor/" + mode, f => recovery(f, mode));
for (const mode of ["erase", "wait", "block"] as const)
  await run("tool/" + mode, f => toolChain(f, mode));
finish();
