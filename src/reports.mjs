import {
  ACTION_NAME,
  ACTION_VERSION,
  DORAFOLIO_PRICING_URL,
  DORAFOLIO_VALIDATOR_URL,
} from "./constants.mjs";
import {
  escapeMarkdownCell,
  escapeMarkdownInline,
  stripAnsiAndCsiSequences,
  stripDiagnosticControlChars,
  truncateWellFormed,
} from "./utils.mjs";

const MAX_SARIF_URI_LENGTH = 256;
const MAX_SARIF_MESSAGE_LENGTH = 2048;
const MAX_SARIF_RULE_DESCRIPTION_LENGTH = 1024;
const MAX_SARIF_RESULTS = 5000;
const MAX_MARKDOWN_CELL_LENGTH = 512;
const MAX_GLEIF_WARNINGS_DISPLAYED = 50;
const MAX_STEP_SUMMARY_BYTES = 200 * 1024;

const truncateReportText = (value, maxLength) =>
  truncateWellFormed(value, maxLength);

const cleanReportMarkdownInput = (value) =>
  stripAnsiAndCsiSequences(value)
    .replaceAll(/\r?\n|[\p{Zl}\p{Zp}]/gu, " ")
    .replaceAll(/[\p{Cc}\p{Cf}]/gu, "")
    .trim();

const escapeBoundedMarkdownCell = (
  value,
  maxLength = MAX_MARKDOWN_CELL_LENGTH
) =>
  escapeMarkdownCell(
    truncateWellFormed(cleanReportMarkdownInput(value), maxLength)
  );

const escapeBoundedMarkdownInline = (
  value,
  maxLength = MAX_MARKDOWN_CELL_LENGTH
) =>
  escapeMarkdownInline(
    truncateWellFormed(cleanReportMarkdownInput(value), maxLength)
  );

const sanitizeSarifUri = (
  rawUri,
  fallback = "reports/FilingIndicators.csv"
) => {
  const posix = truncateReportText(
    stripDiagnosticControlChars(rawUri || fallback)
      .replaceAll("\\", "/")
      .replace(/^\/+/u, ""),
    MAX_SARIF_URI_LENGTH
  );

  return posix.length > 0 && !posix.startsWith("..") ? posix : fallback;
};

const sarifLevelForSeverity = (severity) => {
  if (severity === "blocking") {
    return "error";
  }

  if (severity === "warning") {
    return "warning";
  }

  return "note";
};

export const buildSarifReport = ({ report, targetRelativePath }) => {
  const rulesById = new Map();
  const results = [];
  const fallbackUri = sanitizeSarifUri(
    targetRelativePath || report.packageName
  );

  for (const diag of report.diagnostics.slice(0, MAX_SARIF_RESULTS)) {
    const safeRuleCode = truncateReportText(
      stripDiagnosticControlChars(diag.ruleCode),
      64
    );
    const safeMessage = truncateReportText(
      stripDiagnosticControlChars(diag.message),
      1024
    );
    const safeGuidance = truncateReportText(
      stripDiagnosticControlChars(diag.guidance),
      1024
    );
    const safeColumn = truncateReportText(
      stripDiagnosticControlChars(diag.column ?? ""),
      128
    );
    const safeExpected = diag.expected
      ? truncateReportText(stripDiagnosticControlChars(diag.expected), 256)
      : "";
    const ruleId = `EBA-DORA/${safeRuleCode.replaceAll(/\s+/gu, "-")}`;
    const level = sarifLevelForSeverity(diag.severity);

    if (!rulesById.has(ruleId)) {
      rulesById.set(ruleId, {
        defaultConfiguration: { level },
        fullDescription: {
          text: truncateReportText(
            `EBA DORA Register of Information (ITS (EU) 2024/2956) deterministic check for ${safeRuleCode}. ${safeGuidance}`,
            MAX_SARIF_RULE_DESCRIPTION_LENGTH
          ),
        },
        helpUri: DORAFOLIO_VALIDATOR_URL,
        id: ruleId,
        name: ruleId.replaceAll(/[^A-Za-z0-9_]/gu, "_"),
        properties: {
          tags: ["compliance", "dora", "eba", "xbrl-csv"],
        },
        shortDescription: {
          text: `EBA DORA RoI ${safeRuleCode}`,
        },
      });
    }

    const artifactUri =
      report.sourceKind === "directory" &&
      targetRelativePath &&
      targetRelativePath !== "." &&
      diag.filePath
        ? sanitizeSarifUri(
            `${targetRelativePath}/${diag.filePath}`,
            fallbackUri
          )
        : sanitizeSarifUri(
            report.sourceKind === "zip" ? targetRelativePath : diag.filePath,
            fallbackUri
          );
    const startLine =
      typeof diag.rowNumber === "number" && diag.rowNumber > 0
        ? diag.rowNumber
        : 1;

    const resultProperties = {
      ...(safeColumn ? { column: safeColumn } : {}),
      ...(safeExpected ? { expected: safeExpected } : {}),
    };

    results.push({
      level,
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: artifactUri },
            region: { startLine },
          },
        },
      ],
      message: {
        text: truncateReportText(
          `[${safeRuleCode}] ${safeMessage} Remediation: ${safeGuidance}`,
          MAX_SARIF_MESSAGE_LENGTH
        ),
      },
      partialFingerprints: {
        primaryLocationLineHash: `${artifactUri}:${startLine}:${ruleId}:${safeColumn}`,
      },
      ...(Object.keys(resultProperties).length > 0
        ? { properties: resultProperties }
        : {}),
      ruleId,
    });
  }

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    runs: [
      {
        results,
        tool: {
          driver: {
            informationUri: DORAFOLIO_VALIDATOR_URL,
            name: ACTION_NAME,
            rules: [...rulesById.values()],
            version: ACTION_VERSION,
          },
        },
      },
    ],
    version: "2.1.0",
  };
};

export const buildJsonReport = ({
  checkGleif,
  gleifWarnings = [],
  report,
  resolvedPath,
}) => ({
  action: ACTION_NAME,
  checkGleif: Boolean(checkGleif),
  diagnostics: report.diagnostics,
  gleifWarnings,
  links: {
    pricing: DORAFOLIO_PRICING_URL,
    validator: DORAFOLIO_VALIDATOR_URL,
  },
  packageName: report.packageName,
  resolvedPath,
  ruleCounts: report.ruleCounts,
  sourceKind: report.sourceKind,
  summary: report.summary,
  uniqueValidLeis: report.uniqueValidLeis,
  validatedAt: report.validatedAt,
  version: ACTION_VERSION,
});

export const buildSummaryJson = ({
  checkGleif,
  gleifWarnings = [],
  report,
  reportPath = "",
  resolvedPath,
  sarifPath = "",
}) =>
  JSON.stringify({
    blockingCount: report.summary.blockingCount,
    checkGleif: Boolean(checkGleif),
    gleifWarnings,
    leiCount: report.summary.leiCount,
    packageName: report.packageName,
    passedChecksCount: report.summary.passedChecksCount,
    reportPath,
    resolvedPath,
    ruleCounts: report.ruleCounts,
    sarifPath,
    sourceKind: report.sourceKind,
    templatesDeclaredCount: report.summary.templatesDeclaredCount,
    templatesPresentCount: report.summary.templatesPresentCount,
    totalRows: report.summary.totalRows,
    verdict: report.summary.verdict,
    warningCount: report.summary.warningCount,
  });

export const buildStepSummaryMarkdown = ({
  checkGleif,
  gleifWarnings = [],
  report,
  resolvedPath,
}) => {
  const { summary } = report;
  const statusBadge =
    summary.blockingCount === 0 && summary.warningCount === 0
      ? "PASS — READY FOR NCA"
      : summary.blockingCount === 0
        ? "PASS WITH WARNINGS"
        : "FAIL — WILL BE REJECTED";

  const lines = [
    `# ${ACTION_NAME}`,
    "",
    "| Metric | Result |",
    "| --- | --- |",
    `| **Verdict** | **${escapeMarkdownCell(statusBadge)}** |`,
    `| **Target Package** | \`${escapeBoundedMarkdownCell(resolvedPath || report.packageName, 256)}\` (${escapeBoundedMarkdownCell(report.sourceKind, 64)}) |`,
    `| **Blocking Errors** | **${summary.blockingCount}** |`,
    `| **Warnings** | ${summary.warningCount} |`,
    `| **Passed Rule Groups** | ${summary.passedChecksCount} |`,
    `| **Templates Present / Declared** | ${summary.templatesPresentCount} / 15 present · ${summary.templatesDeclaredCount} / 15 declared |`,
    `| **Data Rows Scanned** | ${summary.totalRows} |`,
    `| **Valid ISO 17442 LEIs** | ${summary.leiCount} (offline Mod-97-10 verified) |`,
    `| **Network / Telemetry Mode** | ${checkGleif ? "Opt-in GLEIF lookup (`api.gleif.org` only)" : "100% Offline (0 outbound network calls)"} |`,
    "",
  ];

  if (gleifWarnings.length > 0) {
    lines.push("> [!WARNING]");
    lines.push("> **Opt-in GLEIF Lookup Warnings**");

    const displayedWarnings = gleifWarnings.slice(
      0,
      MAX_GLEIF_WARNINGS_DISPLAYED
    );

    for (const warning of displayedWarnings) {
      lines.push(`> - ${escapeBoundedMarkdownInline(warning)}`);
    }

    if (gleifWarnings.length > displayedWarnings.length) {
      lines.push(
        `> - _Showing first ${displayedWarnings.length} of ${gleifWarnings.length} GLEIF lookup warnings._`
      );
    }

    lines.push("");
  }

  const blockingDiagnostics = report.diagnostics.filter(
    (item) => item.severity === "blocking"
  );
  const warningDiagnostics = report.diagnostics.filter(
    (item) => item.severity === "warning"
  );
  const infoDiagnostics = report.diagnostics.filter(
    (item) => item.severity === "info"
  );

  if (blockingDiagnostics.length > 0) {
    const displayed = blockingDiagnostics.slice(0, 60);
    lines.push(
      `## Blocking EBA DORA RoI Errors (${blockingDiagnostics.length})`
    );
    lines.push("");
    lines.push(
      "| Rule | File / Template | Line | Column | Issue | Remediation |"
    );
    lines.push("| --- | --- | --- | --- | --- | --- |");

    for (const diag of displayed) {
      const target = diag.filePath || diag.template;
      const lineLabel = diag.rowNumber ? String(diag.rowNumber) : "-";
      lines.push(
        `| \`${escapeBoundedMarkdownCell(diag.ruleCode, 64)}\` | \`${escapeBoundedMarkdownCell(target, 160)}\` | ${lineLabel} | ${escapeBoundedMarkdownCell(diag.column || "-", 96)} | ${escapeBoundedMarkdownCell(diag.message)} | ${escapeBoundedMarkdownCell(diag.guidance)} |`
      );
    }

    if (blockingDiagnostics.length > displayed.length) {
      lines.push("");
      lines.push(
        `_Showing first ${displayed.length} of ${blockingDiagnostics.length} blocking errors._`
      );
    }

    lines.push("");
  }

  if (warningDiagnostics.length > 0) {
    const displayed = warningDiagnostics.slice(0, 30);
    lines.push(`## Warnings (${warningDiagnostics.length})`);
    lines.push("");
    lines.push("| Rule | File / Template | Line | Issue | Remediation |");
    lines.push("| --- | --- | --- | --- | --- |");

    for (const diag of displayed) {
      const target = diag.filePath || diag.template;
      const lineLabel = diag.rowNumber ? String(diag.rowNumber) : "-";
      lines.push(
        `| \`${escapeBoundedMarkdownCell(diag.ruleCode, 64)}\` | \`${escapeBoundedMarkdownCell(target, 160)}\` | ${lineLabel} | ${escapeBoundedMarkdownCell(diag.message)} | ${escapeBoundedMarkdownCell(diag.guidance)} |`
      );
    }

    lines.push("");
  }

  if (infoDiagnostics.length > 0) {
    const displayed = infoDiagnostics.slice(0, 20);
    lines.push(`## Informational Advisories (${infoDiagnostics.length})`);
    lines.push("");
    lines.push("| Rule | File / Template | Line | Notice |");
    lines.push("| --- | --- | --- | --- |");

    for (const diag of displayed) {
      const target = diag.filePath || diag.template;
      const lineLabel = diag.rowNumber ? String(diag.rowNumber) : "-";
      lines.push(
        `| \`${escapeBoundedMarkdownCell(diag.ruleCode, 64)}\` | \`${escapeBoundedMarkdownCell(target, 160)}\` | ${lineLabel} | ${escapeBoundedMarkdownCell(diag.message)} |`
      );
    }

    lines.push("");
  }

  if (blockingDiagnostics.length === 0 && warningDiagnostics.length === 0) {
    lines.push("> [!TIP]");
    lines.push(
      "> All deterministic EBA DORA RoI (ITS (EU) 2024/2956 / DPM 4.0) structural, filing indicator, parameter, encoding, date/number/enum, ISO 17442 LEI checksum, and cross-table integrity checks passed with 0 errors."
    );
    lines.push("");
  }

  lines.push("---");
  lines.push(
    "### Need 1-Click Auto-Repair, Auditor PDF Certificates & Year-Round GLEIF Monitoring?"
  );
  lines.push("");
  lines.push(
    `- **Free Browser-Local Validator (0 bytes uploaded):** [DoraFolio DORA RoI Validator](${DORAFOLIO_VALIDATOR_URL})`
  );
  lines.push(
    `- **1-Click Auto-Repair & Audit Readiness:** [DoraFolio Pricing](${DORAFOLIO_PRICING_URL}) — browser-local xBRL-CSV Auto-Repair, Board & Auditor PDF validation certificates, live GLEIF LEI expiry alerts, and a tamper-evident Article 28(3) SHA-256 audit ledger.`
  );

  const fullMarkdown = `${lines.join("\n")}\n`;

  if (Buffer.byteLength(fullMarkdown, "utf-8") <= MAX_STEP_SUMMARY_BYTES) {
    return fullMarkdown;
  }

  const truncationNotice =
    "\n\n_Step summary truncated to stay within GitHub Actions summary size limits._\n";
  const maxBodyBytes =
    MAX_STEP_SUMMARY_BYTES - Buffer.byteLength(truncationNotice, "utf-8");
  const outLines = [];
  let usedBytes = 0;

  for (const line of lines) {
    const lineWithNewline = `${line}\n`;
    const lineBytes = Buffer.byteLength(lineWithNewline, "utf-8");

    if (usedBytes + lineBytes > maxBodyBytes) {
      break;
    }

    outLines.push(line);
    usedBytes += lineBytes;
  }

  return `${outLines.join("\n")}${truncationNotice}`;
};
