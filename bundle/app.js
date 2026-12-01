import { AnnaAppRuntime } from "/static/anna-apps/_sdk/latest/index.js";
import {
  auditBom,
  evaluateIpdGate,
  formatReviewMinutes,
  traceCrossBoardConnectors,
} from "./bomEngine.js";

const STORAGE_KEY = "hardwareguard/workspace-v1";
const LOCAL_KEY = "hardwareguard:workspace:v1";

const SAMPLES = {
  powerbank: {
    boardName: "PB-2026-RevC Mainboard",
    bomCsv: [
      "designator,value,footprint,mpn,status,voltagerating,busvoltage",
      "U1,IP5356,QFN32,INJOINIC-IP5356,APPROVED,20,12",
      "C12,22uF,0805,GRM21BR61A226ME44,APPROVED,10,12",
      "D1,SMBJ15A,SMA,LITTELFUSE-SMBJ15A,APPROVED,15,12",
      "R4,4.7k,0402,RC0402FR-074K7L,APPROVED,50,5",
      "Q2,AO3400A,SOT23,TBD,UNAPPROVED_ALT,30,12",
    ].join("\n"),
    schematicJson: JSON.stringify(
      [
        { designator: "D1", value: "SMBJ15A", footprint: "SMB" },
        { designator: "R4", value: "10k", footprint: "0402" },
        { designator: "U2", value: "INA219", footprint: "SOT23-8" },
      ],
      null,
      2
    ),
    connectorsJson: "[]",
  },
  clean: {
    boardName: "SensorNode-RevB Production",
    bomCsv: [
      "designator,value,footprint,mpn,status,voltagerating,busvoltage",
      "U1,STM32G030F6P6,TSSOP20,STM32G030F6P6,APPROVED,3.6,3.3",
      "C1,10uF,0603,CL10A106KP8NNNC,APPROVED,10,3.3",
      "R1,10k,0402,RC0402FR-0710KL,APPROVED,50,3.3",
    ].join("\n"),
    schematicJson: JSON.stringify(
      [
        { designator: "U1", value: "STM32G030F6P6", footprint: "TSSOP20" },
        { designator: "C1", value: "10uF", footprint: "0603" },
        { designator: "R1", value: "10k", footprint: "0402" },
      ],
      null,
      2
    ),
    connectorsJson: JSON.stringify(
      [
        { connector: "J1", pin: 1, boardA_net: "VCC_3V3", boardA_voltage: 3.3, boardB_net: "VDD_3V3", boardB_voltage: 3.3 },
      ],
      null,
      2
    ),
  },
  crossboard: {
    boardName: "DockStation Dual-PCB Assembly",
    bomCsv: [
      "designator,value,footprint,mpn,status,voltagerating,busvoltage",
      "J1,Header-2x5,HDR-2.54,MOLEX-90131,APPROVED,250,12",
      "C3,47uF,1206,GRM31CR61E476ME44,APPROVED,25,12",
    ].join("\n"),
    schematicJson: "[]",
    connectorsJson: JSON.stringify(
      [
        { connector: "J1", pin: 1, boardA_net: "VBUS_5V", boardA_voltage: 5, boardB_net: "VIN_12V", boardB_voltage: 12 },
        { connector: "J1", pin: 2, boardA_net: "I2C_SDA", boardA_voltage: 3.3, boardB_net: "NC", boardB_voltage: 0 },
      ],
      null,
      2
    ),
  },
};

let anna = null;
let waiverRecords = {}; // { [findingId]: { approver, justification, acceptedAt } }
let activeModalFinding = null;

/**
 * Snapshot binding verdicts, findings, and export actions strictly to validated inputs (HG-02).
 * status: "VALID" | "INVALID" | "STALE"
 */
let auditState = {
  status: "STALE",
  inputSignature: "",
  snapshotHash: "",
  boardName: "",
  auditDate: "",
  checkedRows: 0,
  checkedSchematicParts: 0,
  checkedPins: 0,
  gate: null,
  findings: [],
  error: null,
  previousValidBoard: null,
  previousValidVerdict: null,
};

function computeSimpleHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function getCurrentInputs() {
  return {
    boardName: document.getElementById("board-name").value.trim() || "Hardware Board",
    bomCsv: document.getElementById("bom-input").value,
    schematicJson: document.getElementById("sch-input").value,
    connectorsJson: document.getElementById("conn-input").value,
  };
}

function getInputSignature(inputs = getCurrentInputs()) {
  return JSON.stringify([
    inputs.boardName,
    inputs.bomCsv,
    inputs.schematicJson,
    inputs.connectorsJson,
  ]);
}

function extractLlmText(resp) {
  if (!resp) return "";
  if (typeof resp.content === "string") return resp.content;
  if (resp.content && typeof resp.content.text === "string") return resp.content.text;
  if (typeof resp.text === "string") return resp.text;
  return JSON.stringify(resp, null, 2);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function getWorkspacePayload() {
  const inputs = getCurrentInputs();
  return {
    boardName: inputs.boardName,
    bomCsv: inputs.bomCsv,
    schematicJson: inputs.schematicJson,
    connectorsJson: inputs.connectorsJson,
    waiverRecords,
  };
}

async function persistWorkspace() {
  const data = getWorkspacePayload();
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(data));
  } catch {
    // ignore
  }
  if (!anna?.storage?.set) return;
  try {
    await anna.storage.set({ key: STORAGE_KEY, value: data });
  } catch (e) {
    console.warn("APS storage.set failed:", e);
  }
}

async function loadWorkspace() {
  let saved = null;
  if (anna?.storage?.get) {
    try {
      const res = await anna.storage.get({ key: STORAGE_KEY });
      if (res?.exists && res.value && typeof res.value === "object") {
        saved = res.value;
      }
    } catch (e) {
      console.warn("APS storage.get failed:", e);
    }
  }
  if (!saved) {
    try {
      saved = JSON.parse(localStorage.getItem(LOCAL_KEY) || "null");
    } catch {
      saved = null;
    }
  }
  if (saved && typeof saved.bomCsv === "string") {
    document.getElementById("board-name").value = saved.boardName || "Hardware Board";
    document.getElementById("bom-input").value = saved.bomCsv;
    document.getElementById("sch-input").value = saved.schematicJson || "[]";
    document.getElementById("conn-input").value = saved.connectorsJson || "[]";
    if (saved.waiverRecords && typeof saved.waiverRecords === "object") {
      waiverRecords = saved.waiverRecords;
    } else {
      waiverRecords = {};
    }
  } else {
    loadSample("powerbank");
  }
}

function loadSample(key) {
  const s = SAMPLES[key] || SAMPLES.powerbank;
  document.getElementById("board-name").value = s.boardName;
  document.getElementById("bom-input").value = s.bomCsv;
  document.getElementById("sch-input").value = s.schematicJson;
  document.getElementById("conn-input").value = s.connectorsJson;
  waiverRecords = {};
  runAudit();
}

function setActionButtonsEnabled(enabled, reason = "") {
  const ids = ["btn-export", "btn-ai-plan", "btn-ai-memo"];
  for (const id of ids) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.disabled = !enabled;
    btn.title = enabled ? "" : reason;
  }
}

function invalidateAuditForError(boardName, errorMessage) {
  const prevBoard = auditState.status === "VALID" ? auditState.boardName : auditState.previousValidBoard;
  const prevVerdict = auditState.status === "VALID" ? auditState.gate?.verdict : auditState.previousValidVerdict;

  auditState = {
    status: "INVALID",
    inputSignature: "",
    snapshotHash: "",
    boardName,
    auditDate: new Date().toISOString().slice(0, 10),
    checkedRows: 0,
    checkedSchematicParts: 0,
    checkedPins: 0,
    gate: null,
    findings: [],
    error: errorMessage,
    previousValidBoard: prevBoard,
    previousValidVerdict: prevVerdict,
  };

  renderGate();
  renderFindings();
  setActionButtonsEnabled(false, "Audit blocked by input error. Fix inputs and re-run Deterministic Audit.");
  document.getElementById("output-meta").textContent = "Sign-off blocked (invalid input)";
  document.getElementById("output-box").textContent =
    `AUDIT BLOCKED — ${boardName}\n` +
    `Status: INVALID_INPUT (Sign-off & minutes export disabled)\n` +
    `Error: ${errorMessage}\n` +
    (prevBoard
      ? `\nNote: Prior result from "${prevBoard}" (${prevVerdict}) has been invalidated and cannot be exported for the current inputs.`
      : "");
}

function markAuditStale() {
  if (auditState.status === "STALE") return;
  const currentSig = getInputSignature();
  if (auditState.status === "VALID" && currentSig === auditState.inputSignature) return;

  const prevBoard = auditState.status === "VALID" ? auditState.boardName : auditState.previousValidBoard;
  const prevVerdict = auditState.status === "VALID" ? auditState.gate?.verdict : auditState.previousValidVerdict;

  auditState = {
    ...auditState,
    status: "STALE",
    gate: null,
    findings: [],
    error: null,
    previousValidBoard: prevBoard,
    previousValidVerdict: prevVerdict,
  };

  renderGate();
  renderFindings();
  setActionButtonsEnabled(false, "Inputs modified since last audit. Click Run Deterministic Audit first.");
  document.getElementById("output-meta").textContent = "Stale — re-audit required";
}

function runAudit() {
  const inputs = getCurrentInputs();
  const { boardName, bomCsv, schematicJson, connectorsJson } = inputs;

  let sch = [];
  let conns = [];
  try {
    const rawSch = schematicJson.trim();
    sch = rawSch ? JSON.parse(rawSch) : [];
    if (!Array.isArray(sch)) {
      throw new Error("Expected a JSON array of schematic component objects.");
    }
  } catch (e) {
    invalidateAuditForError(boardName, "Invalid Schematic JSON: " + e.message);
    return;
  }

  try {
    const rawConn = connectorsJson.trim();
    conns = rawConn ? JSON.parse(rawConn) : [];
    if (!Array.isArray(conns)) {
      throw new Error("Expected a JSON array of cross-board connector objects.");
    }
  } catch (e) {
    invalidateAuditForError(boardName, "Invalid Connectors JSON: " + e.message);
    return;
  }

  const bomRes = auditBom(bomCsv, sch, boardName);
  if (!bomRes.valid) {
    invalidateAuditForError(boardName, bomRes.inputError);
    return;
  }

  const connRes = traceCrossBoardConnectors(conns);
  if (!connRes.valid) {
    invalidateAuditForError(boardName, connRes.inputError);
    return;
  }

  const mergedFindings = [...bomRes.findings, ...connRes.findings].map((f) => {
    const waiver = waiverRecords[f.id] || null;
    return {
      ...f,
      riskAccepted: Boolean(waiver),
      waiver,
    };
  });

  const gate = evaluateIpdGate(boardName, mergedFindings);
  const sig = getInputSignature(inputs);
  const snapshotHash = computeSimpleHash(sig + JSON.stringify(waiverRecords));
  const auditDate = new Date().toISOString().slice(0, 10);

  auditState = {
    status: "VALID",
    inputSignature: sig,
    snapshotHash,
    boardName,
    auditDate,
    checkedRows: bomRes.checkedRows,
    checkedSchematicParts: bomRes.checkedSchematicParts,
    checkedPins: connRes.checkedPins,
    gate,
    findings: mergedFindings,
    error: null,
    previousValidBoard: boardName,
    previousValidVerdict: gate.verdict,
  };

  renderGate();
  renderFindings();
  setActionButtonsEnabled(true);
  document.getElementById("output-meta").textContent = `Bound to ${boardName} · #${snapshotHash}`;
  document.getElementById("output-box").textContent = formatReviewMinutes(
    boardName,
    { gate, findings: mergedFindings },
    {
      auditDate,
      checkedRows: bomRes.checkedRows,
      checkedSchematicParts: bomRes.checkedSchematicParts,
      checkedPins: connRes.checkedPins,
      snapshotHash,
    }
  );
  persistWorkspace();
}

function renderGate() {
  const card = document.getElementById("gate-card");
  const verdictEl = document.getElementById("gate-verdict");
  const subEl = document.getElementById("gate-sub");
  const metricsEl = document.getElementById("gate-metrics");
  const banner = document.getElementById("risk-banner");
  const ownerEl = document.getElementById("owner-summary");

  banner.classList.remove("error");

  if (auditState.status === "INVALID") {
    card.className = "gate-card invalid_input";
    verdictEl.textContent = "INVALID INPUT";
    subEl.textContent = `${auditState.boardName} · Audit blocked (sign-off disabled)`;
    metricsEl.innerHTML = `<span class="metric-pill">Status: <strong>BLOCKED</strong></span>`;
    banner.textContent = `⛔ ${auditState.error}`;
    banner.classList.add("error");
    banner.classList.remove("hidden");
    ownerEl.textContent = "Fix input errors to run audit";
    return;
  }

  if (auditState.status === "STALE" || !auditState.gate) {
    card.className = "gate-card stale";
    verdictEl.textContent = "UNVERIFIED (STALE)";
    subEl.textContent = "Inputs modified — click Run Deterministic Audit to evaluate current board";
    metricsEl.innerHTML = `<span class="metric-pill">Status: <strong>NEEDS RE-AUDIT</strong></span>`;
    if (auditState.previousValidBoard) {
      banner.textContent = `ℹ Previous audit for "${auditState.previousValidBoard}" (${auditState.previousValidVerdict}) is historical/stale and cannot be exported for edited inputs.`;
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }
    ownerEl.textContent = "Pending audit";
    return;
  }

  const gate = auditState.gate;
  card.className = "gate-card " + gate.verdict.toLowerCase();
  verdictEl.textContent =
    gate.verdict === "CONDITIONAL_WAIVER" ? "CONDITIONAL (WAIVED)" : gate.verdict;
  subEl.textContent = `${auditState.boardName} · ${auditState.checkedRows} BOM rows · Snapshot #${auditState.snapshotHash}`;

  const b = gate.breakdown;
  metricsEl.innerHTML = [
    `<span class="metric-pill">Critical: <strong>${b.critical}</strong></span>`,
    `<span class="metric-pill">High: <strong>${b.high}</strong></span>`,
    `<span class="metric-pill">Medium: <strong>${b.medium}</strong></span>`,
    `<span class="metric-pill">Waived: <strong>${gate.acceptedRiskCount}</strong></span>`,
  ].join("");

  if (gate.warningBanner) {
    banner.textContent = "⚠ " + gate.warningBanner;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }

  const owners = Object.entries(gate.ownerWorkload || {})
    .map(([k, v]) => `${k}: ${v}`)
    .join(" · ");
  ownerEl.textContent = owners
    ? `Owners: ${owners}`
    : gate.verdict === "CONDITIONAL_WAIVER"
      ? "0 open defects (waived risks tracked)"
      : "Zero open defects";
}

function renderFindings() {
  const list = document.getElementById("findings-list");
  list.innerHTML = "";

  if (auditState.status === "INVALID") {
    list.innerHTML = `<div class="finding static CRITICAL"><div><strong>INPUT VALIDATION FAILED</strong><div style="margin-top:3px;">${escapeHtml(auditState.error)}</div></div><span class="sev-tag">BLOCKED</span></div>`;
    return;
  }

  if (auditState.status === "STALE" || !auditState.gate) {
    list.innerHTML = `<div class="finding static"><span>Inputs have changed since the last audit. Click <strong>Run Deterministic Audit</strong> to compute current findings.</span><span class="sev-tag">STALE</span></div>`;
    return;
  }

  if (!auditState.findings.length) {
    list.innerHTML = `<div class="finding static" style="border-left-color:var(--green)"><span>✓ All deterministic BOM (${auditState.checkedRows} part(s)) &amp; cross-board (${auditState.checkedPins} pin(s)) checks passed with zero findings.</span><span class="sev-tag">PASS</span></div>`;
    return;
  }

  for (const f of auditState.findings) {
    const row = document.createElement("div");
    row.className = `finding ${f.severity} ${f.riskAccepted ? "accepted" : ""}`;
    const waiverHtml = f.riskAccepted && f.waiver
      ? `<div class="waiver-meta">Waived by ${escapeHtml(f.waiver.approver)} (${escapeHtml(f.waiver.acceptedAt)}): ${escapeHtml(f.waiver.justification)}</div>`
      : "";
    row.innerHTML = `
      <div>
        <div><strong>${escapeHtml(f.id)}</strong> · <span class="muted">${escapeHtml(f.layer)} / ${escapeHtml(f.owner)}</span></div>
        <div style="margin-top:3px;">${escapeHtml(f.summary)}</div>
        ${waiverHtml}
      </div>
      <span class="sev-tag">${f.riskAccepted ? `WAIVED (${escapeHtml(f.severity)})` : escapeHtml(f.severity)}</span>
    `;
    row.onclick = () => openWaiverModal(f);
    list.appendChild(row);
  }
}

function openWaiverModal(finding) {
  activeModalFinding = finding;
  const modal = document.getElementById("waiver-modal");
  const titleEl = document.getElementById("waiver-modal-title");
  const summaryEl = document.getElementById("waiver-finding-summary");
  const policyEl = document.getElementById("waiver-policy-note");
  const fieldsEl = document.getElementById("waiver-form-fields");
  const submitBtn = document.getElementById("waiver-submit");
  const errEl = document.getElementById("waiver-error");

  errEl.classList.add("hidden");
  errEl.textContent = "";

  if (finding.riskAccepted) {
    titleEl.textContent = "Revoke Risk-Acceptance Waiver";
    summaryEl.innerHTML =
      `<div><strong>${escapeHtml(finding.id)}</strong> [${escapeHtml(finding.severity)}]</div>` +
      `<div style="margin-top:4px;">${escapeHtml(finding.summary)}</div>` +
      `<div class="waiver-meta" style="margin-top:6px;">Current Waiver: ${escapeHtml(finding.waiver?.approver || "Unknown")} — ${escapeHtml(finding.waiver?.justification || "")}</div>`;
    policyEl.innerHTML = "Revoking this waiver will reopen the defect and re-evaluate the IPD gate (restoring <strong>REJECT</strong> for open Critical/High findings).";
    fieldsEl.classList.add("hidden");
    submitBtn.textContent = "Revoke Waiver & Reopen";
    submitBtn.className = "btn danger";
  } else {
    titleEl.textContent = "Record Risk-Acceptance Waiver";
    summaryEl.innerHTML =
      `<div><strong>${escapeHtml(finding.id)}</strong> [${escapeHtml(finding.severity)}] · ${escapeHtml(finding.owner)}</div>` +
      `<div style="margin-top:4px;">${escapeHtml(finding.summary)}</div>`;
    policyEl.innerHTML =
      "⚠ Waiving a Critical/High defect does <strong>NOT</strong> grant an unconditional PASS. The gate verdict becomes <strong>CONDITIONAL_WAIVER</strong> and requires documented approver + justification.";
    fieldsEl.classList.remove("hidden");
    document.getElementById("waiver-approver").value = "";
    document.getElementById("waiver-justification").value = "";
    document.getElementById("waiver-ack").checked = false;
    submitBtn.textContent = "Confirm Risk Waiver";
    submitBtn.className = "btn primary";
  }

  modal.classList.remove("hidden");
}

function closeWaiverModal() {
  activeModalFinding = null;
  document.getElementById("waiver-modal").classList.add("hidden");
}

function handleWaiverSubmit() {
  if (!activeModalFinding) return;
  const errEl = document.getElementById("waiver-error");

  if (activeModalFinding.riskAccepted) {
    delete waiverRecords[activeModalFinding.id];
    closeWaiverModal();
    runAudit();
    return;
  }

  const approver = document.getElementById("waiver-approver").value.trim();
  const justification = document.getElementById("waiver-justification").value.trim();
  const ack = document.getElementById("waiver-ack").checked;

  if (approver.length < 2) {
    errEl.textContent = "Approver name & role is required (at least 2 characters).";
    errEl.classList.remove("hidden");
    return;
  }
  if (justification.length < 5) {
    errEl.textContent = "Engineering justification / containment plan is required (at least 5 characters).";
    errEl.classList.remove("hidden");
    return;
  }
  if (!ack) {
    errEl.textContent = "Please check the confirmation box acknowledging that this risk remains tracked.";
    errEl.classList.remove("hidden");
    return;
  }

  waiverRecords[activeModalFinding.id] = {
    approver,
    justification,
    acceptedAt: new Date().toISOString().slice(0, 10),
  };
  closeWaiverModal();
  runAudit();
}

function requireValidCurrentAudit() {
  if (auditState.status !== "VALID" || !auditState.gate || getInputSignature() !== auditState.inputSignature) {
    const outBox = document.getElementById("output-box");
    outBox.textContent =
      "Action blocked: current inputs have not passed Deterministic Audit. Fix any validation errors and click 'Run Deterministic Audit' first.";
    return false;
  }
  return true;
}

async function callHostLlm(systemPrompt, userPrompt, draftLabel) {
  if (!requireValidCurrentAudit()) return;
  const outBox = document.getElementById("output-box");
  const headerBanner =
    `=== UNAPPROVED AI DRAFT (${draftLabel}) ===\n` +
    `Board: ${auditState.boardName} | Audit Date (UTC): ${auditState.auditDate} | Verdict: ${auditState.gate.verdict} | Snapshot: #${auditState.snapshotHash}\n` +
    `Notice: AI-generated draft for review only. Replace any [PLACEHOLDER] fields and obtain human engineering sign-off before factory release.\n` +
    `==========================================\n\n`;

  if (!anna?.llm?.complete) {
    outBox.textContent =
      headerBanner +
      "Connect inside Anna AI OS to run zero-API-key AI Engineering Remediation & Sign-Off Memo generation.\n\n" +
      formatReviewMinutes(auditState.boardName, { gate: auditState.gate, findings: auditState.findings }, {
        auditDate: auditState.auditDate,
        checkedRows: auditState.checkedRows,
        checkedSchematicParts: auditState.checkedSchematicParts,
        checkedPins: auditState.checkedPins,
        snapshotHash: auditState.snapshotHash,
      });
    return;
  }

  outBox.textContent = "Generating AI engineering analysis via Anna Host LLM…";
  try {
    const resp = await anna.llm.complete({
      systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
      maxTokens: 1400,
      temperature: 0.2,
    });
    outBox.textContent = headerBanner + extractLlmText(resp).trim();
  } catch (e) {
    outBox.textContent = "LLM request failed: " + (e?.message || String(e));
  }
}

async function main() {
  const badge = document.getElementById("host-badge");
  try {
    anna = await AnnaAppRuntime.connect();
    await anna.window.set_title({ title: "HardwareGuard BOM Studio" });
    badge.textContent = "Anna OS Connected";
  } catch {
    badge.textContent = "Local Preview";
  }

  await loadWorkspace();
  runAudit();

  for (const id of ["board-name", "bom-input", "sch-input", "conn-input"]) {
    document.getElementById(id).addEventListener("input", markAuditStale);
  }

  document.getElementById("sample-select").addEventListener("change", (e) => {
    loadSample(e.target.value);
  });
  document.getElementById("btn-audit").addEventListener("click", runAudit);

  document.getElementById("btn-export").addEventListener("click", () => {
    if (!requireValidCurrentAudit()) return;
    document.getElementById("output-box").textContent = formatReviewMinutes(
      auditState.boardName,
      { gate: auditState.gate, findings: auditState.findings },
      {
        auditDate: auditState.auditDate,
        checkedRows: auditState.checkedRows,
        checkedSchematicParts: auditState.checkedSchematicParts,
        checkedPins: auditState.checkedPins,
        snapshotHash: auditState.snapshotHash,
      }
    );
  });

  document.getElementById("btn-ai-plan").addEventListener("click", async () => {
    if (!requireValidCurrentAudit()) return;
    const minutes = formatReviewMinutes(
      auditState.boardName,
      { gate: auditState.gate, findings: auditState.findings },
      {
        auditDate: auditState.auditDate,
        checkedRows: auditState.checkedRows,
        checkedSchematicParts: auditState.checkedSchematicParts,
        checkedPins: auditState.checkedPins,
        snapshotHash: auditState.snapshotHash,
      }
    );
    await callHostLlm(
      "You are a Principal Hardware & Manufacturing NPI Engineer. Given deterministic PCBA BOM/L4 audit findings, write a concrete ECO remediation plan grouped by owner (Hardware Eng, Procurement, Firmware), specifying exact capacitor derating/footprint criteria and DVT bench verification steps. STRICT RULES: (1) Never dismiss Critical/High defects; (2) Never invent dates, author names, job titles, or approval statuses not supplied in the input; (3) Use the exact Audit Date provided and use explicit placeholders like [Author Name / Role] or [Approver Name / Role] for any unsupplied metadata; (4) Label the output clearly as an unapproved AI draft.",
      `Verified Metadata:\n- Audit Date (UTC): ${auditState.auditDate}\n- Board Name: ${auditState.boardName}\n- Author / Approver: [Not supplied — use explicit placeholders]\n\n${minutes}`,
      "AI ECO Plan"
    );
  });

  document.getElementById("btn-ai-memo").addEventListener("click", async () => {
    if (!requireValidCurrentAudit()) return;
    const minutes = formatReviewMinutes(
      auditState.boardName,
      { gate: auditState.gate, findings: auditState.findings },
      {
        auditDate: auditState.auditDate,
        checkedRows: auditState.checkedRows,
        checkedSchematicParts: auditState.checkedSchematicParts,
        checkedPins: auditState.checkedPins,
        snapshotHash: auditState.snapshotHash,
      }
    );
    await callHostLlm(
      "Draft a concise IPD Pilot/Mass-Production Gate sign-off memo for factory SMT and engineering stakeholders based ONLY on the verified deterministic audit minutes provided. STRICT RULES: (1) Clearly state Status: UNAPPROVED AI DRAFT; (2) Use ONLY the supplied Audit Date and Board Name — NEVER invent historical dates or author names/titles (use explicit placeholders [Prepared By: Name / Role] and [Approver: Name / Role]); (3) Clearly distinguish unconditional PASS from CONDITIONAL_WAIVER (risk-accepted release) and prominently include every waived defect's recorded approver and justification; (4) Never override a REJECT verdict.",
      `Verified Metadata:\n- Audit Date (UTC): ${auditState.auditDate}\n- Board Name: ${auditState.boardName}\n- Prepared By: [Author Name / Role]\n- Approver: [Approver Name / Role]\n\n${minutes}`,
      "AI Sign-Off Memo"
    );
  });

  document.getElementById("waiver-close").addEventListener("click", closeWaiverModal);
  document.getElementById("waiver-cancel").addEventListener("click", closeWaiverModal);
  document.getElementById("waiver-submit").addEventListener("click", handleWaiverSubmit);
}

main();
