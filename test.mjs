import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  auditBom,
  evaluateIpdGate,
  formatReviewMinutes,
  traceCrossBoardConnectors,
  validateBomCsv,
} from "./bundle/bomEngine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function runPluginLines(requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, "plugin.mjs")], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`exit ${code}: ${err}`));
      const lines = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolve(lines);
    });
    for (const r of requests) {
      child.stdin.write(JSON.stringify(r) + "\n");
    }
    child.stdin.end();
  });
}

test("Anna Executa v1.1 stdio protocol: describe, health, and invoke audit_bom", async () => {
  const bomCsv = fs.readFileSync(
    path.join(__dirname, "../hardwareguard-mcp/fixtures/sample_pcba_bom.csv"),
    "utf8"
  );
  const schJson = fs.readFileSync(
    path.join(__dirname, "../hardwareguard-mcp/fixtures/sample_schematic.json"),
    "utf8"
  );

  const resps = await runPluginLines([
    { jsonrpc: "2.0", id: 1, method: "describe" },
    { jsonrpc: "2.0", id: 2, method: "health" },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "invoke",
      params: { tool: "audit_bom", arguments: { bom_csv: bomCsv, schematic_json: schJson } },
    },
  ]);

  assert.equal(resps.length, 3);
  assert.equal(resps[0].result.name, "hardwareguard-bom-auditor");
  assert.equal(resps[1].result.status, "ready");
  assert.equal(resps[2].result.success, true);
  assert.equal(resps[2].result.data.gate.verdict, "REJECT");
  assert.match(resps[2].result.data.review_minutes_md, /BOM-FP-D1/);
});

test("HG-01: Malformed, empty, and header-only BOM inputs are rejected (never PASS)", () => {
  const malformed = auditBom("not a BOM", [], "QA malformed-bom");
  assert.equal(malformed.valid, false);
  assert.equal(malformed.gate.verdict, "INVALID_INPUT");
  assert.equal(malformed.gate.unconditionalPass, false);

  const blank = auditBom("   \n  ", [], "QA blank-bom");
  assert.equal(blank.valid, false);
  assert.equal(blank.gate.verdict, "INVALID_INPUT");

  const headerOnly = auditBom(
    "designator,value,footprint,mpn,status,voltagerating,busvoltage",
    [],
    "QA header-only"
  );
  assert.equal(headerOnly.valid, false);
  assert.equal(headerOnly.gate.verdict, "INVALID_INPUT");

  const minutes = formatReviewMinutes("QA malformed-bom", malformed);
  assert.match(minutes, /INVALID_INPUT/);
  assert.doesNotMatch(minutes, /Release Verdict\*\*:\s*\*\*PASS\*\*/);

  // Positive control: valid capacitor fixture still passes
  const validCap = auditBom(
    "designator,value,footprint,mpn,status,voltagerating,busvoltage\nC1,10uF,0603,QA-CAP-001,APPROVED,10,5",
    [],
    "QA valid"
  );
  assert.equal(validCap.valid, true);
  assert.equal(validCap.gate.verdict, "PASS");
  assert.equal(validCap.gate.unconditionalPass, true);
});

test("HG-02: Connector validation rejects non-array / malformed entries and detects 5V vs 12V conflict", () => {
  const badType = traceCrossBoardConnectors({ connector: "J1" });
  assert.equal(badType.valid, false);
  assert.equal(badType.gate.verdict, "INVALID_INPUT");

  const conflict = traceCrossBoardConnectors([
    { connector: "J1", pin: 1, boardA_net: "QA_A_5V", boardA_voltage: 5, boardB_net: "QA_B_12V", boardB_voltage: 12 },
  ]);
  assert.equal(conflict.valid, true);
  assert.equal(conflict.gate.verdict, "REJECT");
  assert.equal(conflict.findings.length, 1);
  assert.equal(conflict.findings[0].id, "L4-VOLT-J1-P1");
});

test("HG-03: Critical risk waiver never converts REJECT into unconditional PASS", () => {
  const conflict = traceCrossBoardConnectors([
    { connector: "J1", pin: 1, boardA_net: "QA_A_5V", boardA_voltage: 5, boardB_net: "QA_B_12V", boardB_voltage: 12 },
  ]);
  const waivedFindings = conflict.findings.map((f) => ({
    ...f,
    riskAccepted: true,
    waiver: {
      approver: "Alex Chen, Hardware Lead",
      justification: "Prototype bench test only with inline 5V LDO adapter cable",
      acceptedAt: "2026-12-01",
    },
  }));
  const gate = evaluateIpdGate("QA Waiver 5V to 12V", waivedFindings);
  assert.equal(gate.verdict, "CONDITIONAL_WAIVER");
  assert.equal(gate.unconditionalPass, false);
  assert.equal(gate.acceptedCriticalOrHigh, 1);
  assert.match(gate.warningBanner, /NOT UNCONDITIONAL PASS/i);

  const minutes = formatReviewMinutes("QA Waiver 5V to 12V", { gate, findings: waivedFindings }, { auditDate: "2026-12-01" });
  assert.match(minutes, /CONDITIONAL_WAIVER/);
  assert.match(minutes, /Alex Chen, Hardware Lead/);
  assert.match(minutes, /inline 5V LDO adapter cable/);
});

test("HG-04: Built-in Production-Ready Board (PASS) sample returns PASS; capacitor derating & IC over-voltage still enforced", () => {
  const cleanBom = [
    "designator,value,footprint,mpn,status,voltagerating,busvoltage",
    "U1,STM32G030F6P6,TSSOP20,STM32G030F6P6,APPROVED,3.6,3.3",
    "C1,10uF,0603,CL10A106KP8NNNC,APPROVED,10,3.3",
    "R1,10k,0402,RC0402FR-0710KL,APPROVED,50,3.3",
  ].join("\n");
  const cleanSch = [
    { designator: "U1", value: "STM32G030F6P6", footprint: "TSSOP20" },
    { designator: "C1", value: "10uF", footprint: "0603" },
    { designator: "R1", value: "10k", footprint: "0402" },
  ];
  const cleanRes = auditBom(cleanBom, cleanSch, "SensorNode-RevB Production");
  assert.equal(cleanRes.valid, true);
  assert.equal(cleanRes.gate.verdict, "PASS");
  assert.equal(cleanRes.findings.length, 0);

  // Under-rated capacitor (10V on 12V bus) is still CRITICAL
  const badCap = auditBom(
    "designator,value,footprint,mpn,status,voltagerating,busvoltage\nC12,22uF,0805,GRM21BR61A226ME44,APPROVED,10,12",
    [],
    "Bad Cap Board"
  );
  assert.equal(badCap.gate.verdict, "REJECT");
  assert.equal(badCap.findings[0].id, "BOM-DERATE-C12");
  assert.equal(badCap.findings[0].severity, "CRITICAL");

  // Over-voltage IC (3.6V max on 5V bus) is still CRITICAL
  const badIc = auditBom(
    "designator,value,footprint,mpn,status,voltagerating,busvoltage\nU1,STM32G030F6P6,TSSOP20,STM32G030F6P6,APPROVED,3.6,5",
    [],
    "Overvolt IC Board"
  );
  assert.equal(badIc.gate.verdict, "REJECT");
  assert.equal(badIc.findings[0].id, "BOM-OVERVOLT-U1");
});

test("HG-05 & app.js static guard: AI prompts forbid invented dates/titles and enforce unapproved draft banner", () => {
  const appSource = fs.readFileSync(path.join(__dirname, "bundle/app.js"), "utf8");
  assert.match(appSource, /UNAPPROVED AI DRAFT/);
  assert.match(appSource, /NEVER invent.*dates/i);
  assert.match(appSource, /\[Author Name \/ Role\]/);
  assert.match(appSource, /markAuditStale/);
  assert.match(appSource, /invalidateAuditForError/);
  assert.match(appSource, /openWaiverModal/);
});

test("validateBomCsv catches rows with invalid designators", () => {
  const res = validateBomCsv("designator,value\n123bad,10uF");
  assert.equal(res.valid, false);
});
