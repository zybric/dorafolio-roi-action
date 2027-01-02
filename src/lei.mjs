import {
  ACTION_VERSION,
  GLEIF_API_BASE_URL,
  GLEIF_CONCURRENCY,
  GLEIF_TIMEOUT_MS,
  MAX_GLEIF_LOOKUPS,
  MAX_GLEIF_RESPONSE_BYTES,
} from "./constants.mjs";
import { stripDiagnosticControlChars, truncateWellFormed } from "./utils.mjs";

const LEI_FORMAT_PATTERN = /^[A-Z0-9]{18}[0-9]{2}$/u;
const LEI_CHECK_DIGITS_MIN = 2;
const LEI_CHECK_DIGITS_MAX = 98;

const hasValidLeiCheckDigitRange = (lei) => {
  const checkDigits = Number(lei.slice(18, 20));

  return (
    checkDigits >= LEI_CHECK_DIGITS_MIN && checkDigits <= LEI_CHECK_DIGITS_MAX
  );
};

export const normalizeLei = (raw) =>
  String(raw ?? "")
    .trim()
    .toUpperCase()
    .replaceAll(/\s+/gu, "");

export const isValidLeiSyntax = (raw) =>
  typeof raw === "string" &&
  LEI_FORMAT_PATTERN.test(raw) &&
  hasValidLeiCheckDigitRange(raw);

export const computeIso7064Mod97 = (lei) => {
  const normalized = normalizeLei(lei);

  if (
    !LEI_FORMAT_PATTERN.test(normalized) ||
    !hasValidLeiCheckDigitRange(normalized)
  ) {
    return -1;
  }

  let remainder = 0;

  for (const char of normalized) {
    const code = char.codePointAt(0) ?? 0;

    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      const numeric = code - 55;
      remainder = (remainder * 100 + numeric) % 97;
    } else {
      return -1;
    }
  }

  return remainder;
};

export const isValidLeiChecksum = (raw) => computeIso7064Mod97(raw) === 1;

export const describeLeiFailureReason = (raw) => {
  const str = String(raw ?? "");
  const trimmed = str.trim();

  if (trimmed.length === 0) {
    return "value is blank";
  }

  if (str !== trimmed) {
    return "contains forbidden leading or trailing whitespace";
  }

  if (trimmed.length !== 20) {
    return `length is ${trimmed.length} character(s) instead of exactly 20`;
  }

  if (/[a-z]/u.test(trimmed)) {
    return "contains lowercase characters (LEIs must be uppercase A–Z and digits 0–9)";
  }

  if (!LEI_FORMAT_PATTERN.test(trimmed)) {
    return "does not match ISO 17442 format ^[A-Z0-9]{18}[0-9]{2}$ (18 uppercase alphanumeric characters + 2 numeric check digits)";
  }

  if (!hasValidLeiCheckDigitRange(trimmed)) {
    return `trailing check digits "${trimmed.slice(18, 20)}" are outside the valid ISO 7064 range 02–98`;
  }

  if (computeIso7064Mod97(trimmed) !== 1) {
    return "failed ISO 7064 Mod-97-10 check-digit verification";
  }

  return "failed ISO 17442 LEI validation";
};

const FICTIONAL_SAMPLE_LEI_PREFIX = "999900";

export const isFictionalSampleLei = (raw) => {
  const normalized = normalizeLei(raw);

  return (
    isValidLeiSyntax(normalized) &&
    normalized.startsWith(FICTIONAL_SAMPLE_LEI_PREFIX) &&
    !normalized.includes("DUMMY")
  );
};

export const partitionLiveGleifLeis = (leis) => {
  const uniqueValid = [...new Set(leis.map(normalizeLei))].filter(
    (code) => isValidLeiSyntax(code) && isValidLeiChecksum(code)
  );
  const fictionalSampleLeis = [];
  const liveLookupLeis = [];

  for (const code of uniqueValid) {
    if (isFictionalSampleLei(code)) {
      fictionalSampleLeis.push(code);
    } else {
      liveLookupLeis.push(code);
    }
  }

  return { fictionalSampleLeis, liveLookupLeis };
};

export const normalizeLegalName = (value) =>
  String(value ?? "")
    .normalize("NFKC")
    .trim()
    .toUpperCase()
    .replaceAll(/[.'"‘’“”`´]/gu, "")
    .replaceAll(/[,;:/()\-–—_]/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();

export const isRenewalWithinDays = (
  nextRenewalDate,
  days = 30,
  nowMs = Date.now()
) => {
  if (!nextRenewalDate) {
    return false;
  }

  const parsedMs = Date.parse(nextRenewalDate);

  if (!Number.isFinite(parsedMs)) {
    return false;
  }

  return parsedMs <= nowMs + days * 24 * 60 * 60 * 1000;
};

export const evaluateGleifDrift = ({
  expectedCountry,
  expectedName,
  record,
}) => {
  const statusUpper = record.registrationStatus?.trim().toUpperCase() ?? "";
  const lookupFailed =
    (record.source === "error" && statusUpper !== "INVALID_CHECKSUM") ||
    statusUpper === "LOOKUP_UNAVAILABLE" ||
    statusUpper === "RATE_LIMITED";

  const statusIssue =
    !lookupFailed &&
    (!record.found ||
      (record.registrationStatus !== null && statusUpper !== "ISSUED"));

  const nameMatch =
    lookupFailed || !record.found || !expectedName || !record.legalName
      ? true
      : normalizeLegalName(expectedName) ===
        normalizeLegalName(record.legalName);

  const countryMatch =
    lookupFailed || !record.found || !expectedCountry || !record.country
      ? true
      : expectedCountry.trim().toUpperCase() ===
        record.country.trim().toUpperCase();

  return {
    countryMatch,
    expectedCountry,
    expectedName,
    expiresWithin30Days: Boolean(record.expiresWithin30Days),
    lei: record.lei,
    lookupFailed,
    nameMatch,
    record,
    statusIssue,
  };
};

const isPlainGleifObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const ACTION_GLEIF_FORBIDDEN_STATUS_CHARS_PATTERN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ACTION_VALID_GLEIF_REGISTRATION_STATUS_PATTERN =
  /^[A-Za-z][A-Za-z0-9_-]{1,31}$/u;

const readTrimmedGleifString = (value) => {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : null;
};

const readValidActionGleifRegistrationStatus = (value) => {
  if (
    typeof value !== "string" ||
    ACTION_GLEIF_FORBIDDEN_STATUS_CHARS_PATTERN.test(value)
  ) {
    return null;
  }

  const asciiTrimmed = value.replaceAll(/^ +| +$/gu, "");

  return ACTION_VALID_GLEIF_REGISTRATION_STATUS_PATTERN.test(asciiTrimmed)
    ? asciiTrimmed.toUpperCase()
    : null;
};

const truncateGleifStatusError = (raw, maxLen = 240) => {
  const cleaned = stripDiagnosticControlChars(raw)
    .replaceAll(/\s+/gu, " ")
    .trim();

  return truncateWellFormed(cleaned, maxLen);
};

const buildMalformedGleifPayloadError = (lei) => ({
  country: null,
  expiresWithin30Days: false,
  found: false,
  legalName: null,
  lei,
  nextRenewalDate: null,
  registrationStatus: null,
  source: "error",
  statusError: "GLEIF API returned a malformed HTTP 200 payload.",
});

const buildOversizedGleifResponseError = (lei) => ({
  country: null,
  expiresWithin30Days: false,
  found: false,
  legalName: null,
  lei,
  nextRenewalDate: null,
  registrationStatus: null,
  source: "error",
  statusError: `GLEIF API response exceeded maximum size limit (${MAX_GLEIF_RESPONSE_BYTES} bytes).`,
});

const cancelGleifResponseBodySafely = async (response) => {
  try {
    await response?.body?.cancel?.();
  } catch {
    // Ignore stream cancellation errors when discarding responses.
  }
};

const parseBoundedContentLength = (response) => {
  const raw = response?.headers?.get?.("content-length");

  if (typeof raw !== "string") {
    return null;
  }

  const trimmed = raw.trim();

  if (!/^\d+$/u.test(trimmed)) {
    return null;
  }

  return Number(trimmed);
};

const readBoundedGleifJsonResponse = async (response) => {
  const declaredLength = parseBoundedContentLength(response);

  if (declaredLength !== null && declaredLength > MAX_GLEIF_RESPONSE_BYTES) {
    await cancelGleifResponseBodySafely(response);

    return { ok: false, reason: "oversized" };
  }

  if (response?.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;

    try {
      for (;;) {
        const { done, value } = await reader.read();

        if (done) {
          break;
        }

        if (value === undefined) {
          continue;
        }

        const chunk =
          value instanceof Uint8Array ? value : new Uint8Array(value);

        if (chunk.byteLength === 0) {
          continue;
        }

        if (totalBytes + chunk.byteLength > MAX_GLEIF_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});

          return { ok: false, reason: "oversized" };
        }

        chunks.push(chunk);
        totalBytes += chunk.byteLength;
      }
    } finally {
      reader.releaseLock();
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;

    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }

    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(combined);

      return { ok: true, payload: JSON.parse(text) };
    } catch {
      return { ok: false, reason: "malformed" };
    }
  }

  if (typeof response?.text === "function") {
    const text = await response.text();

    if (Buffer.byteLength(text, "utf-8") > MAX_GLEIF_RESPONSE_BYTES) {
      return { ok: false, reason: "oversized" };
    }

    try {
      return { ok: true, payload: JSON.parse(text) };
    } catch {
      return { ok: false, reason: "malformed" };
    }
  }

  if (typeof response?.json === "function") {
    try {
      return { ok: true, payload: await response.json() };
    } catch {
      return { ok: false, reason: "malformed" };
    }
  }

  return { ok: false, reason: "malformed" };
};

const fetchSingleGleifRecord = async (lei, { fetchImpl, nowMs }) => {
  const url = `${GLEIF_API_BASE_URL}/${encodeURIComponent(lei)}`;

  try {
    const response = await fetchImpl(url, {
      headers: {
        Accept: "application/vnd.api+json, application/json",
        "User-Agent": `dorafolio-roi-action/${ACTION_VERSION}`,
      },
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(GLEIF_TIMEOUT_MS),
    });

    if (response.status === 404) {
      await cancelGleifResponseBodySafely(response);

      return {
        country: null,
        expiresWithin30Days: false,
        found: false,
        legalName: null,
        lei,
        nextRenewalDate: null,
        registrationStatus: "NOT_FOUND",
        source: "live",
      };
    }

    if (!response.ok) {
      await cancelGleifResponseBodySafely(response);

      return {
        country: null,
        expiresWithin30Days: false,
        found: false,
        legalName: null,
        lei,
        nextRenewalDate: null,
        registrationStatus: null,
        source: "error",
        statusError: `GLEIF API returned HTTP ${response.status}.`,
      };
    }

    const bodyResult = await readBoundedGleifJsonResponse(response);

    if (!bodyResult.ok) {
      return bodyResult.reason === "oversized"
        ? buildOversizedGleifResponseError(lei)
        : buildMalformedGleifPayloadError(lei);
    }

    const { payload } = bodyResult;

    if (!isPlainGleifObject(payload) || !isPlainGleifObject(payload.data)) {
      return buildMalformedGleifPayloadError(lei);
    }

    const attributes = payload.data.attributes;

    if (!isPlainGleifObject(attributes)) {
      return buildMalformedGleifPayloadError(lei);
    }

    const registration = attributes.registration;

    if (!isPlainGleifObject(registration)) {
      return buildMalformedGleifPayloadError(lei);
    }

    const registrationStatus = readValidActionGleifRegistrationStatus(
      registration.status
    );

    if (registrationStatus === null) {
      return buildMalformedGleifPayloadError(lei);
    }

    const entity = isPlainGleifObject(attributes.entity)
      ? attributes.entity
      : null;
    const legalNameObj =
      entity && isPlainGleifObject(entity.legalName) ? entity.legalName : null;
    const legalAddressObj =
      entity && isPlainGleifObject(entity.legalAddress)
        ? entity.legalAddress
        : null;

    const legalName = legalNameObj
      ? readTrimmedGleifString(legalNameObj.name)
      : null;
    const rawCountry = legalAddressObj
      ? readTrimmedGleifString(legalAddressObj.country)
      : null;
    const country = rawCountry ? rawCountry.toUpperCase() : null;
    const nextRenewalDate = readTrimmedGleifString(
      registration.nextRenewalDate
    );

    return {
      country,
      expiresWithin30Days: isRenewalWithinDays(nextRenewalDate, 30, nowMs),
      found: true,
      legalName,
      lei,
      nextRenewalDate,
      registrationStatus,
      source: "live",
    };
  } catch (error) {
    const message = truncateGleifStatusError(
      error instanceof Error ? error.message : String(error)
    );

    return {
      country: null,
      expiresWithin30Days: false,
      found: false,
      legalName: null,
      lei,
      nextRenewalDate: null,
      registrationStatus: null,
      source: "error",
      statusError: `Unable to reach api.gleif.org: ${message}`,
    };
  }
};

export const fetchGleifRecordsBatch = async (
  leis,
  { fetchImpl = fetch, maxLookups = MAX_GLEIF_LOOKUPS, nowMs = Date.now() } = {}
) => {
  const { fictionalSampleLeis, liveLookupLeis } = partitionLiveGleifLeis(leis);
  const limited = liveLookupLeis.slice(0, maxLookups);
  const truncated = liveLookupLeis.length > limited.length;
  const recordsByLei = new Map();
  const warnings = [];

  if (truncated) {
    warnings.push(
      `Opt-in GLEIF lookup capped at ${maxLookups} unique LEIs (skipped ${liveLookupLeis.length - limited.length}).`
    );
  }

  let cursor = 0;

  const worker = async () => {
    while (cursor < limited.length) {
      const idx = cursor;
      cursor += 1;
      const lei = limited[idx];
      const record = await fetchSingleGleifRecord(lei, { fetchImpl, nowMs });

      recordsByLei.set(lei, record);

      if (record.source === "error" && record.statusError) {
        warnings.push(`GLEIF lookup failed for ${lei}: ${record.statusError}`);
      }
    }
  };

  const workerCount = Math.min(GLEIF_CONCURRENCY, limited.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return {
    recordsByLei,
    skippedSampleLeis: fictionalSampleLeis,
    truncated,
    warnings,
  };
};
