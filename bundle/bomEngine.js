/**
 * HardwareGuard Deterministic BOM, Cross-Board & IPD Release-Gate Engine
 * Distilled from real-world PCBA mass-production audits (L0-L4 taxonomy).
 */

const DESIGNATOR_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const CAPACITOR_DES_RE = /^(C|CP)\d/i;
const CAPACITOR_VAL_RE = /\b\d+(?:\.\d+)?\s*(?:p|n|u|µ|m)f\b/i;

export function validateBomCsv(csvText) {
  const raw = String(csvText ?? "");
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return {
      valid: false,
      error: "BOM CSV input is empty. Provide a header row (including 'designator') and at least one component row.",
      headers: [],
      rows: [],
    };
  }

  const headers = lines[0].split(",").map((h) => h.trim().toLowerCase());
  if (headers.length < 2 || !headers.includes("designator")) {
    return {
      valid: false,
      error:
        "Malformed BOM CSV header. First row must be comma-separated and include a 'designator' column (e.g. designator,value,footprint,mpn,status,voltagerating,busvoltage).",
      headers,
      rows: [],
    };
  }

  if (lines.length < 2) {
    return {
      valid: false,
      error: "Incomplete BOM CSV: header row found, but no component data rows were provided.",
      headers,
      rows: [],
    };
  }

  const rows = [];
  const invalidRowLines = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",").map((c) => c.trim());
    const row = {};
    headers.forEach((h, idx) => {
      row[h] = cols[idx] ?? "";
    });
    const des = String(row.designator || "").trim();
    if (!des || !DESIGNATOR_RE.test(des)) {
      invalidRowLines.push(i + 1);
      continue;
    }
    rows.push(row);
  }

  if (rows.length === 0) {
    return {
      valid: false,
      error:
        "BOM CSV contains no valid component rows with a valid designator (e.g. C1, U1, R4).",
      headers,
      rows: [],
    };
  }

  if (invalidRowLines.length > 0) {
    return {
      valid: false,
      error: `Malformed BOM CSV row(s) at line ${invalidRowLines.join(", ")}: missing or invalid designator.`,
      headers,
      rows: [],
    };
  }

  return { valid: true, error: null, headers, rows };
}

export function parseBomCsv(csvText) {
  const res = validateBomCsv(csvText);
  return res.valid ? res.rows : [];
}

export function isCapacitorComponent(designator, value = "") {
  return CAPACITOR_DES_RE.test(String(designator || "").trim()) ||
    CAPACITOR_VAL_RE.test(String(value || "").trim());
}

export function routeOwner(layer) {
  switch (String(layer || "").toUpperCase()) {
    case "L0":
    case "L1":
    case "L4":
      return "Hardware Engineering";
    case "L2":
      return "Procurement / Component Eng";
    case "L3":
      return "Firmware Engineering";
    default:
      return "Hardware PM";
  }
}

export function auditBom(bomCsv, schematicComponents = [], boardName = "BOM-Audit") {
  const validation = validateBomCsv(bomCsv);
  if (!validation.valid) {
    return {
      valid: false,
      inputError: validation.error,
      checkedRows: 0,
      checkedSchematicParts: 0,
      findings: [],
      gate: {
        boardName,
        verdict: "INVALID_INPUT",
        unconditionalPass: false,
        openCount: 0,
        breakdown: { critical: 0, high: 0, medium: 0, low: 0 },
        acceptedRiskCount: 0,
        acceptedCriticalOrHigh: 0,
        ownerWorkload: {},
        warningBanner: `AUDIT BLOCKED: ${validation.error}`,
      },
    };
  }

  if (!Array.isArray(schematicComponents)) {
    const err = "Schematic Reference JSON must be a JSON array of component objects.";
    return {
      valid: false,
      inputError: err,
      checkedRows: 0,
      checkedSchematicParts: 0,
      findings: [],
      gate: {
        boardName,
        verdict: "INVALID_INPUT",
        unconditionalPass: false,
        openCount: 0,
        breakdown: { critical: 0, high: 0, medium: 0, low: 0 },
        acceptedRiskCount: 0,
        acceptedCriticalOrHigh: 0,
        ownerWorkload: {},
        warningBanner: `AUDIT BLOCKED: ${err}`,
      },
    };
  }

  const rows = validation.rows;
  const findings = [];
  const seenDesignators = new Map();
  const schMap = new Map(
    schematicComponents
      .filter((c) => c && typeof c === "object" && c.designator)
      .map((c) => [String(c.designator).trim().toUpperCase(), c])
  );

  for (const row of rows) {
    const des = String(row.designator || "").trim().toUpperCase();
    const val = String(row.value || "").trim();
    const fp = String(row.footprint || "").trim();
    const mpn = String(row.mpn || "").trim();
    const status = String(row.status || "APPROVED").trim().toUpperCase();
    const vRated = parseFloat(row.voltagerating || "0");
    const vBus = parseFloat(row.busvoltage || "0");

    if (!des) continue;

    // Rule 1: Duplicate designator
    if (seenDesignators.has(des)) {
      findings.push({
        id: `BOM-DUP-${des}`,
        layer: "L2",
        severity: "CRITICAL",
        designator: des,
        owner: routeOwner("L2"),
        summary: `Duplicate designator ${des} appears multiple times in BOM`,
        riskAccepted: false,
      });
    }
    seenDesignators.set(des, row);

    // Rule 2: Missing MPN or unapproved substitute
    if (!mpn || mpn === "TBD" || mpn === "N/A") {
      findings.push({
        id: `BOM-MPN-${des}`,
        layer: "L2",
        severity: "HIGH",
        designator: des,
        owner: routeOwner("L2"),
        summary: `${des} (${val || "no value"}) is missing a qualified Manufacturer Part Number (MPN)`,
        riskAccepted: false,
      });
    }
    if (status === "UNAPPROVED_ALT" || status === "EOL") {
      findings.push({
        id: `BOM-STATUS-${des}`,
        layer: "L2",
        severity: "HIGH",
        designator: des,
        owner: routeOwner("L2"),
        summary: `${des} (${mpn || "unassigned MPN"}) has lifecycle/approval risk: ${status}`,
        riskAccepted: false,
      });
    }

    // Rule 3: Voltage rating checks
    // - Capacitors (C*, CP*, or capacitance values): require >= 1.25x derating margin
    // - Non-capacitors (ICs, resistors, diodes, connectors, etc.): flag if bus voltage exceeds rated maximum (vRated < vBus)
    if (Number.isFinite(vRated) && Number.isFinite(vBus) && vRated > 0 && vBus > 0) {
      const margin = vRated / vBus;
      if (isCapacitorComponent(des, val)) {
        if (margin < 1.25) {
          findings.push({
            id: `BOM-DERATE-${des}`,
            layer: "L2",
            severity: margin < 1.1 ? "CRITICAL" : "HIGH",
            designator: des,
            owner: routeOwner("L1"),
            summary: `Capacitor ${des} voltage derating insufficient: rated ${vRated}V vs ${vBus}V bus (${margin.toFixed(2)}x < 1.25x minimum)`,
            riskAccepted: false,
          });
        }
      } else if (vRated < vBus) {
        findings.push({
          id: `BOM-OVERVOLT-${des}`,
          layer: "L2",
          severity: "CRITICAL",
          designator: des,
          owner: routeOwner("L1"),
          summary: `${des} voltage rating exceeded: rated max ${vRated}V < ${vBus}V bus`,
          riskAccepted: false,
        });
      }
    }

    // Rule 4: Cross-check against schematic truth (Value swap & Footprint mismatch)
    if (schMap.has(des)) {
      const sch = schMap.get(des);
      if (sch.value && val && String(sch.value).toLowerCase() !== val.toLowerCase()) {
        findings.push({
          id: `BOM-VAL-${des}`,
          layer: "L2",
          severity: "CRITICAL",
          designator: des,
          owner: routeOwner("L2"),
          summary: `${des} value mismatch: Schematic=${sch.value} vs BOM=${val} (possible swapped component)`,
          riskAccepted: false,
        });
      }
      if (sch.footprint && fp && String(sch.footprint).toLowerCase() !== fp.toLowerCase()) {
        findings.push({
          id: `BOM-FP-${des}`,
          layer: "L2",
          severity: "CRITICAL",
          designator: des,
          owner: routeOwner("L1"),
          summary: `${des} footprint mismatch: Schematic=${sch.footprint} vs BOM=${fp} (pads will not fit PCB)`,
          riskAccepted: false,
        });
      }
    }
  }

  // Rule 5: Schematic components missing from BOM
  for (const [des, sch] of schMap.entries()) {
    if (!seenDesignators.has(des)) {
      findings.push({
        id: `BOM-MISS-${des}`,
        layer: "L2",
        severity: "HIGH",
        designator: des,
        owner: routeOwner("L2"),
        summary: `Schematic part ${des} (${sch.value || "unknown"}) is missing from BOM`,
        riskAccepted: false,
      });
    }
  }

  return {
    valid: true,
    inputError: null,
    checkedRows: rows.length,
    checkedSchematicParts: schMap.size,
    findings,
    gate: evaluateIpdGate(boardName, findings),
  };
}

export function traceCrossBoardConnectors(connectors = []) {
  if (!Array.isArray(connectors)) {
    const err = "Cross-Board Mated Connectors JSON must be a JSON array.";
    return {
      valid: false,
      inputError: err,
      checkedPins: 0,
      findings: [],
      gate: {
        boardName: "CrossBoard-L4",
        verdict: "INVALID_INPUT",
        unconditionalPass: false,
        openCount: 0,
        breakdown: { critical: 0, high: 0, medium: 0, low: 0 },
        acceptedRiskCount: 0,
        acceptedCriticalOrHigh: 0,
        ownerWorkload: {},
        warningBanner: `AUDIT BLOCKED: ${err}`,
      },
    };
  }

  const findings = [];
  for (let idx = 0; idx < connectors.length; idx++) {
    const c = connectors[idx];
    if (!c || typeof c !== "object" || !c.connector || c.pin === undefined || c.pin === null) {
      const err = `Invalid connector entry at index ${idx}: expected object with 'connector' and 'pin'.`;
      return {
        valid: false,
        inputError: err,
        checkedPins: 0,
        findings: [],
        gate: {
          boardName: "CrossBoard-L4",
          verdict: "INVALID_INPUT",
          unconditionalPass: false,
          openCount: 0,
          breakdown: { critical: 0, high: 0, medium: 0, low: 0 },
          acceptedRiskCount: 0,
          acceptedCriticalOrHigh: 0,
          ownerWorkload: {},
          warningBanner: `AUDIT BLOCKED: ${err}`,
        },
      };
    }

    const vA = Number(c.boardA_voltage ?? 0);
    const vB = Number(c.boardB_voltage ?? 0);
    const netA = String(c.boardA_net || "NC").trim();
    const netB = String(c.boardB_net || "NC").trim();

    if (vA > 0 && vB > 0 && Math.abs(vA - vB) > 0.2) {
      findings.push({
        id: `L4-VOLT-${c.connector}-P${c.pin}`,
        layer: "L4",
        severity: "CRITICAL",
        owner: routeOwner("L4"),
        summary: `Cross-board voltage conflict on ${c.connector} Pin ${c.pin}: Board A (${netA}=${vA}V) mated to Board B (${netB}=${vB}V)`,
        riskAccepted: false,
      });
    } else if ((netA === "NC" && netB !== "NC") || (netB === "NC" && netA !== "NC")) {
      findings.push({
        id: `L4-OPEN-${c.connector}-P${c.pin}`,
        layer: "L4",
        severity: "HIGH",
        owner: routeOwner("L4"),
        summary: `Disconnected cross-board signal on ${c.connector} Pin ${c.pin}: Board A='${netA}' vs Board B='${netB}'`,
        riskAccepted: false,
      });
    }
  }
  return {
    valid: true,
    inputError: null,
    checkedPins: connectors.length,
    findings,
    gate: evaluateIpdGate("CrossBoard-L4", findings),
  };
}

/**
 * Conservative IPD Tape-Out / Pilot Release Gate:
 * - Any open CRITICAL or HIGH -> REJECT
 * - Only open MEDIUM -> CONDITIONAL
 * - Zero open CRITICAL/HIGH/MEDIUM, but >=1 risk-accepted CRITICAL/HIGH -> CONDITIONAL_WAIVER
 *   (NEVER an unconditional PASS; explicit risk acceptance must be tracked with approver + justification)
 * - Zero open CRITICAL/HIGH/MEDIUM and zero risk-accepted CRITICAL/HIGH -> PASS (unconditional)
 */
export function evaluateIpdGate(boardName, issues = []) {
  const open = issues.filter((i) => !i.riskAccepted);
  const accepted = issues.filter((i) => i.riskAccepted);

  const countBy = (list, sev) =>
    list.filter((i) => String(i.severity || "").toUpperCase() === sev).length;

  const openCritical = countBy(open, "CRITICAL");
  const openHigh = countBy(open, "HIGH");
  const openMedium = countBy(open, "MEDIUM");
  const openLow = countBy(open, "LOW");
  const acceptedCriticalOrHigh = countBy(accepted, "CRITICAL") + countBy(accepted, "HIGH");

  let verdict = "PASS";
  if (openCritical > 0 || openHigh > 0) {
    verdict = "REJECT";
  } else if (openMedium > 0) {
    verdict = "CONDITIONAL";
  } else if (acceptedCriticalOrHigh > 0) {
    verdict = "CONDITIONAL_WAIVER";
  }

  const byOwner = {};
  for (const item of open) {
    const owner = item.owner || routeOwner(item.layer);
    byOwner[owner] = (byOwner[owner] || 0) + 1;
  }

  let warningBanner = null;
  if (verdict === "CONDITIONAL_WAIVER") {
    warningBanner = `RISK-ACCEPTED RELEASE (NOT UNCONDITIONAL PASS): ${acceptedCriticalOrHigh} Critical/High defect(s) were explicitly waived with recorded justification and remain visible on the board.`;
  } else if (acceptedCriticalOrHigh > 0) {
    warningBanner = `RISK WARNING: ${acceptedCriticalOrHigh} Critical/High defect(s) were explicitly risk-accepted and remain visible on the board.`;
  }

  return {
    boardName,
    verdict,
    unconditionalPass: verdict === "PASS",
    openCount: open.length,
    breakdown: { critical: openCritical, high: openHigh, medium: openMedium, low: openLow },
    acceptedRiskCount: accepted.length,
    acceptedCriticalOrHigh,
    ownerWorkload: byOwner,
    warningBanner,
  };
}

export function formatReviewMinutes(boardName, auditResult, metadata = {}) {
  const gate = auditResult?.gate || auditResult;
  if (!gate || gate.verdict === "INVALID_INPUT") {
    const reason = auditResult?.inputError || gate?.warningBanner || "Invalid or incomplete input.";
    return [
      `# Hardware IPD Review Minutes — ${boardName}`,
      "",
      `- **Audit Status**: **INVALID_INPUT (Sign-Off Blocked)**`,
      `- **Reason**: ${reason}`,
      `- **Action Required**: Fix input errors and re-run Deterministic Audit before generating release minutes.`,
    ].join("\n") + "\n";
  }

  const findings = auditResult?.findings || [];
  const auditDate = metadata.auditDate || new Date().toISOString().slice(0, 10);
  const verdictLabel =
    gate.verdict === "CONDITIONAL_WAIVER"
      ? "CONDITIONAL_WAIVER (Risk-Accepted Release — NOT an Unconditional PASS)"
      : gate.verdict;

  const lines = [
    `# Hardware IPD Review Minutes — ${boardName}`,
    "",
    `- **Audit Date (UTC)**: ${auditDate}`,
    `- **Release Verdict**: **${verdictLabel}**`,
  ];

  if (typeof metadata.checkedRows === "number") {
    lines.push(
      `- **Audited Scope**: ${metadata.checkedRows} BOM component(s), ${metadata.checkedSchematicParts ?? 0} schematic reference(s), ${metadata.checkedPins ?? 0} cross-board pin(s)`
    );
  }
  if (metadata.snapshotHash) {
    lines.push(`- **Input Snapshot ID**: \`${metadata.snapshotHash}\``);
  }

  lines.push(
    `- **Open Defects**: ${gate.openCount} (Critical: ${gate.breakdown.critical}, High: ${gate.breakdown.high}, Medium: ${gate.breakdown.medium}, Low: ${gate.breakdown.low})`,
    `- **Risk-Accepted Ledger**: ${gate.acceptedRiskCount} (${gate.acceptedCriticalOrHigh} Critical/High)`
  );

  if (gate.warningBanner) {
    lines.push(`- **Executive Alert**: ${gate.warningBanner}`);
  }

  lines.push("", "## Deterministic Findings by Owner", "");
  if (findings.length === 0) {
    lines.push("_No defects detected across validated BOM, schematic, and cross-board inputs._");
  } else {
    for (const f of findings) {
      if (f.riskAccepted) {
        const approver = f.waiver?.approver || "[Approver Not Recorded]";
        const justification = f.waiver?.justification || "[Justification Not Recorded]";
        const acceptedAt = f.waiver?.acceptedAt ? ` · ${f.waiver.acceptedAt}` : "";
        lines.push(
          `- **[RISK-ACCEPTED · ${f.severity}]** \`${f.id}\` (${f.owner || routeOwner(f.layer)}): ${f.summary}`
        );
        lines.push(`  - _Waiver Approver_: ${approver}${acceptedAt}`);
        lines.push(`  - _Waiver Justification_: ${justification}`);
      } else {
        lines.push(`- **[${f.severity}]** \`${f.id}\` (${f.owner || routeOwner(f.layer)}): ${f.summary}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}
