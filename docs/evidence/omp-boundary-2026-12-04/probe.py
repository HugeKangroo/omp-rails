"""Run from any directory with Python 3 and omp on PATH. No model prompt."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

EXT = r"""
import fs from "node:fs";

export default function (pi: any) {
  pi.registerTool({
    name: "oe_probe_echo", label: "Probe echo", description: "Synthetic test tool",
    parameters: { type: "object", properties: {} },
    async execute() { return { content: [{ type: "text", text: "ok" }] }; }
  });
  pi.registerCommand("oe-probe", {
    description: "Test session storage and observe the extension surface",
    async handler(_: string, ctx: any) {
      const sdk = pi.pi, S = sdk.SessionManager;
      const tool = pi.getAllTools().find((t: any) => t.name === "oe_probe_echo");
      const report: any = {
        exports: Object.fromEntries(["createAgentSession", "runSubprocess", "runSubagentRunRequest",
          "TaskTool"].map(k => [k, typeof sdk[k]])),
        commandContextInvokeTool: typeof ctx.invokeTool,
        syntheticToolListed: Boolean(tool),
        listedToolExecute: typeof tool?.execute
      };
      const sm = S.create(ctx.cwd, ctx.cwd + "/stage");
      let file;
      try {
        sm.appendCustomEntry("flow-link", {flowId:"demo",stageId:"one"});
        sm.appendMessage({role:"user",content:"sample",timestamp:Date.now()});
        sm.appendMessage({role:"assistant",content:[{type:"text",text:"example"}],
          timestamp:Date.now(),api:"test",provider:"test",model:"test",stopReason:"stop",
          usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
            cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
        await sm.flush();
        file = sm.getSessionFile();
      } finally { await sm.close(); }
      const reopened = await S.open(file);
      try {
        report.branch = reopened.getBranch().map((e:any) =>
          e.type === "custom" ? [e.customType,e.data.flowId,e.data.stageId] :
          [e.message.role, typeof e.message.content === "string" ?
            e.message.content : e.message.content[0].text]);
      } finally { await reopened.close(); }
      fs.writeFileSync(process.env.OE_REPORT, JSON.stringify(report));
    }
  });
}
"""


def main():
    with tempfile.TemporaryDirectory(prefix="oe-boundary-") as folder:
        root = Path(folder).resolve()
        ext, report = root / "probe.ts", root / "report.json"
        ext.write_text(EXT, encoding="utf-8")
        version = subprocess.check_output(["omp", "--version"], cwd=root, text=True).strip()
        subprocess.run(
            ["omp", "--cwd", str(root), "--no-extensions", "--extension", str(ext),
             "--no-context-files", "--no-skills", "--no-rules", "--no-lsp", "--no-title",
             "--offline", "--no-session", "--print", "/oe-probe"],
            cwd=root, env=dict(os.environ, OE_REPORT=str(report)), check=True,
            stdout=subprocess.DEVNULL, timeout=30,
        )
        result = json.loads(report.read_text(encoding="utf-8"))
        print(json.dumps(dict(omp=version, **result), indent=2))
        if result["branch"] != [["flow-link", "demo", "one"], ["user", "sample"],
                                ["assistant", "example"]]:
            raise SystemExit("Session round trip did not preserve the fixture")


if __name__ == "__main__":
    main()
