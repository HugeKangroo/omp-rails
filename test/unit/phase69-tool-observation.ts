import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TurnTracker } from "../../src/core/policy.ts";
import { EnhanceStore } from "../../src/core/store.ts";
import { appendObservationNotice, inspectToolResultCompleteness, type ToolResultObservationInput } from "../../src/core/tool-observation.ts";
import type { ObservedToolCall, SupervisorPulse } from "../../src/core/types.ts";
import { executeRoleStep } from "../../src/flow/orchestrator.ts";
import { renderSupervisorPrompt } from "../../src/jobs/supervisor.ts";
import { createOmpRoleSessionRunner } from "../../src/omp/session.ts";
import { discoverRoles } from "../../src/roles/loader.ts";

const block = (text: string) => ({ type: "text", text });
const codes = (event: ToolResultObservationInput) => inspectToolResultCompleteness(event).map(signal => signal.code);

describe("live specialist tool observations", () => {
  test("reports only explicit truncation markers and non-final line ranges", () => {
    for (const event of [
      { details: { truncated: true } },
      { details: { shownLineStart: 20, shownLineEnd: 24, totalLines: 31 } },
      { content: [block("Showing lines 20-24 of 31")] },
      { content: [block("line\n[13 more lines not shown]")] },
      { content: [block("output truncated")] },
      { content: [block("content truncated")] },
      { content: [block("header\n[Output truncated: 2500 bytes]")] },
      { content: [block("warning: Output truncated to 20 lines")] },
    ]) expect(codes({ toolName: "read", ...event })).toEqual(["truncated_output"]);
    expect(codes({ toolName: "read", content: "Showing lines 1-5 of 5" })).toEqual([]);
  });

  test("recognizes explicit continuation in JSON envelopes and thin external reads", () => {
    for (const value of [
      { has_more: true }, { incomplete: true }, { data: { pagination: { next_cursor: "cursor" } } },
      { meta: { nextPageToken: "page" } }, { partial: true }, { truncated: true },
    ]) expect(codes({ toolName: "list", content: [block(JSON.stringify(value))] })).toEqual(["partial_pagination"]);
    const input = { path: "https://example.org/" };
    for (const toolName of ["read", "web_fetch", "fetch"]) {
      expect(codes({ toolName, input, content: [block("Title only")] })).toEqual(["thin_external_fetch"]);
      expect(codes({ toolName, input, content: "x".repeat(1000) })).toEqual([]);
    }
    expect(codes({ toolName: "read", input: { path: "local.txt" }, content: "Title only" })).toEqual([]);
    expect(codes({ toolName: "fetch", input, content: [block("")] })).toEqual(["thin_external_fetch"]);
    for (const content of [
      [{ type: "image", mimeType: "image/png", data: "sample" }],
      [block("Figure 1"), { type: "attachment", mimeType: "application/pdf", name: "report.pdf" }],
    ]) {
      const event = { toolName: "read", input, content };
      expect(appendObservationNotice(event)).toBeUndefined();
      const call = new TurnTracker().recordToolExecutionEnd(tmpdir(), { ...event, result: { content } });
      expect(call.observationSignals).toBeUndefined();
      expect(call.externalSources?.[0]?.thinContent).toBe(true); // Sparse text still warrants caution when used as textual evidence.
    }
  });

  test("leaves complete results, internal tools, explicit errors and passing bash logs alone", () => {
    const quiet = [
      { toolName: "read", content: [block("all rows")] },
      { toolName: "read", details: { truncated: true }, isError: true },
      { toolName: "enhance_handoff", details: { truncated: true } },
      { toolName: "bash", content: [block("PASS: expected error: No such file\n42 tests passed")], details: { exitCode: 0 } },
      { toolName: "bash", content: [block('PASS: prints "output truncated" for a partial response')], details: { exitCode: 0 } },
      { toolName: "read", content: [block("This section explains how content truncated by the caller is handled.")] },
      { toolName: "list", content: [block('{"has_more": false, "meta":{"next_cursor":" "},"rows":[{"partial":true}]}')] },
      { toolName: "list", content: [block('invalid example: {"has_more": true}')] },
    ];
    for (const event of quiet) {
      expect(codes(event)).toEqual([]);
      expect(appendObservationNotice(event)).toBeUndefined();
    }
    expect(appendObservationNotice({ toolName: "read", details: { truncated: true }, content: "no content blocks" })).toBeUndefined();
  });

  test("skips notices and ledger signals for unexecuted and failed tools", () => {
    const cases = [
      { toolName: "web_fetch", details: { __synthetic: true, executed: false } },
      { toolName: "web_fetch", details: { __synthetic: true } },
      { toolName: "web_fetch", details: { executed: false } },
      { toolName: "bash", details: { exitCode: 1, truncated: true } },
      { toolName: "bash", details: { code: 1, truncated: true } },
    ];
    for (const { toolName, details } of cases) {
      const content = [block("short result")];
      const event = { toolName, content, details, isError: false };
      expect(codes(event)).toEqual([]);
      expect(appendObservationNotice(event)).toBeUndefined();
      const call = new TurnTracker().recordToolExecutionEnd(tmpdir(), { toolName, isError: false, result: { content, details } });
      expect(call.executionOutcome).toBe(toolName === "bash" ? "error" : "not_executed");
      expect(call.observationSignals).toBeUndefined();
    }
    const failed = new TurnTracker().recordToolExecutionEnd(tmpdir(), {
      toolName: "bash", exitCode: 1, result: { content: [block("output truncated")] },
    });
    expect(failed.executionOutcome).toBe("error");
    expect(failed.observationSignals).toBeUndefined();
  });

  test("preserves original blocks and records identical codes for raw events and annotated history", () => {
    const image = { type: "image", mimeType: "image/png", data: "sample" };
    const text = block('{"has_more": true}');
    const content = Object.freeze([image, text]);
    const event = { toolName: "list", content, details: { truncated: true } };
    const updated = appendObservationNotice(event)!;
    expect(content).toEqual([image, text]);
    expect(updated.content).toHaveLength(3);
    expect(updated.content[0]).toBe(image);
    expect(updated.content[1]).toBe(text);
    expect(appendObservationNotice({ ...event, ...updated })).toBeUndefined();
    for (const source of [content, updated.content]) {
      const tracker = new TurnTracker();
      const call = tracker.recordToolExecutionEnd(tmpdir(), {
        toolName: "list", result: { content: source, details: event.details },
      });
      expect(call.observationSignals).toEqual(["truncated_output", "partial_pagination"]);
      expect(call.outputSnippet).toBe(text.text);
    }
    const unrelated = new TurnTracker().recordToolExecutionEnd(tmpdir(), {
      toolName: "list", result: { content: [text, block("[omp-enhance observation] ordinary tool text")] },
    });
    expect(unrelated.outputSnippet).toContain("ordinary tool text");
    expect(unrelated.observationSignals).toBeUndefined();
  });

  test("specialist guard sends one notice to the model and its latest codes to the supervisor", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "phase69-observation-"));
    const store = new EnhanceStore(path.join(cwd, "state.sqlite"));
    const roles = discoverRoles({ cwd, builtinRolesDir: path.resolve(import.meta.dir, "../../roles"), globalRolesDir: path.join(cwd, "none") });
    type Handler = (event: Record<string, unknown>) => { content?: unknown[] } | undefined;
    const handlers = new Map<string, Handler>();
    const finished = Promise.withResolvers<void>();
    let modelContent: unknown[] | undefined;
    const seen: ObservedToolCall[] = [];
    let inspected: SupervisorPulse | undefined;
    const session = {
      messages: [],
      async prompt() {
        if (modelContent) return;
        const ids = { toolCallId: "page", toolName: "list" };
        const event = { ...ids, content: [block('{"meta":{"next_cursor":"page2"}}')] };
        modelContent = handlers.get("tool_result")?.(event)?.content;
        handlers.get("tool_execution_end")?.({ ...ids, result: { content: modelContent } });
        handlers.get("tool_execution_end")?.({ toolCallId: "full", toolName: "read", result: { content: [block("all")] } });
        await finished.promise;
      },
      abort() { finished.resolve(); },
      dispose() {}, steer() {}, getLastAssistantText: () => "", getLastAssistantMessage: () => null,
    };
    const pi = {
      getAllTools: () => [{ name: "read" }],
      pi: { settings: {}, async createAgentSession(config: { preloadedPreparedExtensions: { factory(host: unknown): void }[] }) {
        for (const ext of config.preloadedPreparedExtensions) ext.factory({ on: (key: string, fn: Handler) => handlers.set(key, fn) });
        return { session };
      } },
    };
    try {
      const prompt = renderSupervisorPrompt(roles.get("supervisor")!, "role_session");
      expect(prompt).toMatch(/pulse\.observationSignals[^\n]*alone never justify an abort/i);
      await executeRoleStep({
        cwd, store, role: roles.get("dev")!, mandate: store.upsertMandate({ goal: "Inspect results" }), upstreamHandoff: null, toTarget: "user",
        runner: createOmpRoleSessionRunner(pi, { cwd, modelRegistry: {} }),
        observer: { onToolEnd: (_stageId, call) => { seen.push(call); } },
        supervisor: {
          role: roles.get("supervisor")!, initialDelayMs: 0, inspector: { async evaluatePulse(pulse) {
            inspected = pulse;
            finished.resolve();
            return { action: "continue", reason: "observed", nextCheckSec: 1 };
          } },
        },
      });
      expect(modelContent).toHaveLength(2);
      expect(modelContent![1]).toMatchObject({ type: "text", text: expect.stringContaining("[omp-enhance observation]") });
      expect(seen[0]?.observationSignals).toEqual(["partial_pagination"]);
      expect(seen[1]?.observationSignals).toBeUndefined();
      expect(inspected?.observationSignals).toEqual(["partial_pagination"]);
      expect(inspected?.lastCompletedError).toBeUndefined();
    } finally {
      finished.resolve(); store.close(); rmSync(cwd, { recursive: true, force: true });
    }
  });
});
