const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

const LENIENT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: false,
  ignoreBOM: true,
});

export const readString = (value, fallback = "") =>
  typeof value === "string" ? value.trim() : fallback;

export const parseBooleanInput = (raw, defaultValue) => {
  const normalized = readString(raw).toLowerCase();

  if (normalized.length === 0) {
    return defaultValue;
  }

  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }

  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }

  throw new Error(
    `Invalid boolean value "${raw}". Expected "true" or "false".`
  );
};

export const toWellFormedSafe = (value) => {
  const raw = String(value ?? "");
  let result = "";
  let chunkStart = 0;

  for (let index = 0; index < raw.length; index += 1) {
    const codePoint = raw.codePointAt(index) ?? 0;

    if (codePoint > 0xff_ff) {
      index += 1;
      continue;
    }

    if (codePoint >= 0xd8_00 && codePoint <= 0xdf_ff) {
      result += `${raw.slice(chunkStart, index)}\uFFFD`;
      chunkStart = index + 1;
    }
  }

  if (chunkStart === 0) {
    return raw;
  }

  return result + raw.slice(chunkStart);
};

export const truncateWellFormed = (value, maxLength) => {
  const safe = toWellFormedSafe(value);

  if (maxLength <= 0) {
    return "";
  }

  if (safe.length <= maxLength) {
    return safe;
  }

  if (maxLength <= 3) {
    let cut = maxLength;

    if (cut > 0 && (safe.codePointAt(cut - 1) ?? 0) > 0xff_ff) {
      cut -= 1;
    }

    return safe.slice(0, cut);
  }

  let cut = maxLength - 3;

  if (cut > 0 && (safe.codePointAt(cut - 1) ?? 0) > 0xff_ff) {
    cut -= 1;
  }

  return `${safe.slice(0, cut)}...`;
};

export const stripAnsiAndCsiSequences = (value) =>
  toWellFormedSafe(value)
    .replaceAll(/\u001B\[[0-?]*[ -/]*[@-~]/gu, "")
    .replaceAll(/\u009B[0-?]*[ -/]*[@-~]/gu, "")
    .replaceAll(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)?/gu, "")
    .replaceAll(/\u001B[@-Z\\\-_]/gu, "");

export const stripDiagnosticControlChars = (value) =>
  stripAnsiAndCsiSequences(value)
    .replaceAll(/[\r\n\t\p{Zl}\p{Zp}]+/gu, " ")
    .replaceAll(/[\p{Cc}\p{Cf}]/gu, "");

export const escapeMarkdownCell = (value) =>
  stripAnsiAndCsiSequences(value)
    .replaceAll(/\r?\n|[\p{Zl}\p{Zp}]/gu, " ")
    .replaceAll(/[\p{Cc}\p{Cf}]/gu, "")
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replaceAll("`", "\\`")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .trim();

export const escapeMarkdownInline = (value) =>
  escapeMarkdownCell(value).replaceAll("*", "\\*").replaceAll("_", "\\_");

export const escapeGitHubCommandValue = (value) =>
  stripAnsiAndCsiSequences(value)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A")
    .replaceAll(/[\t\p{Zl}\p{Zp}]/gu, " ")
    .replaceAll(/[\p{Cc}\p{Cf}]/gu, "");

export const escapeGitHubCommandProperty = (value) =>
  escapeGitHubCommandValue(value).replaceAll(":", "%3A").replaceAll(",", "%2C");

export const decodeUtf8WithDiagnostics = (bytes) => {
  const u8 =
    bytes instanceof Uint8Array
      ? bytes
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const hasUtf8Bom =
    u8.byteLength >= 3 && u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf;
  const payload = hasUtf8Bom ? u8.subarray(3) : u8;

  let invalidUtf8 = false;
  let text = "";

  try {
    text = STRICT_UTF8_DECODER.decode(payload);
  } catch {
    invalidUtf8 = true;
    text = LENIENT_UTF8_DECODER.decode(payload);
  }

  const hasReplacementChar = text.includes("\uFFFD");

  return {
    hasReplacementChar,
    hasUtf8Bom,
    invalidUtf8,
    text,
  };
};

export const detectCsvDelimiter = (firstLine) => {
  let commaCount = 0;
  let semicolonCount = 0;
  let inQuotes = false;

  for (const ch of firstLine) {
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ",") {
        commaCount += 1;
      } else if (ch === ";") {
        semicolonCount += 1;
      }
    }
  }

  return semicolonCount > commaCount ? ";" : ",";
};

export const parseCsvText = (rawText, { trimCells = true } = {}) => {
  const cleaned = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;

  if (cleaned.trim().length === 0) {
    return { delimiter: ",", rows: [], unclosedQuote: false };
  }

  const firstNewline = cleaned.search(/[\r\n]/u);
  const firstLine =
    firstNewline === -1 ? cleaned : cleaned.slice(0, firstNewline);
  const delimiter = detectCsvDelimiter(firstLine);
  const rows = [];
  let currentRow = [];
  let currentField = "";
  let inQuotes = false;

  const pushCell = () => {
    currentRow.push(trimCells ? currentField.trim() : currentField);
    currentField = "";
  };

  for (let index = 0; index < cleaned.length; index += 1) {
    const ch = cleaned[index] ?? "";

    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[index + 1] === '"') {
          currentField += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      pushCell();
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && cleaned[index + 1] === "\n") {
        index += 1;
      }

      pushCell();

      if (currentRow.some((cell) => cell.trim().length > 0)) {
        rows.push(currentRow);
      }

      currentRow = [];
    } else {
      currentField += ch;
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    pushCell();

    if (currentRow.some((cell) => cell.trim().length > 0)) {
      rows.push(currentRow);
    }
  }

  return { delimiter, rows, unclosedQuote: inQuotes };
};

export const extractRawCsvFirstLine = (text, hasUtf8Bom = false) => {
  const textWithBom =
    hasUtf8Bom && !text.startsWith("\uFEFF") ? `\uFEFF${text}` : text;
  const breakIndex = textWithBom.search(/[\r\n]/u);

  return breakIndex === -1 ? textWithBom : textWithBom.slice(0, breakIndex);
};

export const isStrictIsoDate = (raw) => {
  const match = String(raw ?? "")
    .trim()
    .match(/^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})$/u);

  if (!match?.groups) {
    return false;
  }

  const year = Number(match.groups.year);
  const month = Number(match.groups.month);
  const day = Number(match.groups.day);

  if (
    year < 1900 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
};

export const isValidReportingPeriodDate = (raw) => {
  const str = String(raw ?? "");

  if (str !== str.trim() || !isStrictIsoDate(str)) {
    return false;
  }

  const year = Number(str.slice(0, 4));

  return year >= 1970 && year <= 2999;
};
