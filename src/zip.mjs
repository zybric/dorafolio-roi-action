import { inflateRawSync } from "node:zlib";

import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  MAX_ATTACHMENT_ZIP_COMPRESSED_BYTES,
  MAX_ATTACHMENT_ZIP_COUNT,
  MAX_ATTACHMENT_ZIP_ENTRIES,
  MAX_ATTACHMENT_ZIP_RATIO,
  MAX_ATTACHMENT_ZIP_UNCOMPRESSED_BYTES,
  MAX_SINGLE_FILE_BYTES,
  MAX_TOTAL_ATTACHMENT_ZIP_ENTRIES,
} from "./constants.mjs";
import { stripDiagnosticControlChars, truncateWellFormed } from "./utils.mjs";

const ZIP_EOCD_SIGNATURE = 0x06_05_4b_50;
const ZIP_CD_SIGNATURE = 0x02_01_4b_50;
const ZIP_LFH_SIGNATURE = 0x04_03_4b_50;
const ZIP_DATA_DESCRIPTOR_SIGNATURE = 0x08_07_4b_50;
const ZIP64_LOCATOR_SIGNATURE = 0x07_06_4b_50;
const ZIP64_EOCD_SIGNATURE = 0x06_06_4b_50;
const ZIP64_EXTRA_ID = 0x0001;
const UINT16_MAX = 0xff_ff;
const UINT32_MAX = 0xff_ff_ff_ff;
const ZIP_MAX_COMMENT_LENGTH = 65_535;
const ZIP_ENCRYPTED_FLAG = 0x0001;
const ZIP_DATA_DESCRIPTOR_FLAG = 0x0008;
const ZIP_STRONG_ENCRYPTED_FLAG = 0x0040;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_WINZIP_AES_METHOD = 99;
const ZIP_UNIX_FILE_TYPE_MASK = 0o17_0000;
const ZIP_UNIX_SYMLINK_MODE = 0o12_0000;

const FORBIDDEN_ZIP_UNIX_FILE_TYPES = new Map([
  [ZIP_UNIX_SYMLINK_MODE, "symbolic link (S_IFLNK)"],
  [0o01_0000, "FIFO/named pipe (S_IFIFO)"],
  [0o02_0000, "character device (S_IFCHR)"],
  [0o06_0000, "block device (S_IFBLK)"],
  [0o14_0000, "socket (S_IFSOCK)"],
]);

const getForbiddenZipUnixFileType = (externalFileAttributes) => {
  const upperMode = externalFileAttributes >>> 16;

  if (upperMode === 0) {
    return null;
  }

  const fileType = upperMode & ZIP_UNIX_FILE_TYPE_MASK;

  return FORBIDDEN_ZIP_UNIX_FILE_TYPES.get(fileType) ?? null;
};

const ZIP_NAME_UTF8_STRICT_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});
const ZIP_NAME_UTF8_LENIENT_DECODER = new TextDecoder("utf-8", {
  fatal: false,
  ignoreBOM: true,
});

const decodeZipNameLatin1 = (bytes) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "latin1"
  );

const decodeZipEntryName = (bytes, isUtf8) => {
  if (!isUtf8) {
    return { invalidUtf8: false, rawName: decodeZipNameLatin1(bytes) };
  }

  try {
    return {
      invalidUtf8: false,
      rawName: ZIP_NAME_UTF8_STRICT_DECODER.decode(bytes),
    };
  } catch {
    return {
      invalidUtf8: true,
      rawName: ZIP_NAME_UTF8_LENIENT_DECODER.decode(bytes),
    };
  }
};

const readU64Safe = (buffer, offset) => {
  const low = buffer.readUInt32LE(offset);
  const high = buffer.readUInt32LE(offset + 4);

  if (high > 0x00_1f_ff_ff) {
    throw createArchiveLimitError(
      "Archive ZIP64 offset or size exceeds safe integer bounds."
    );
  }

  return high * 4_294_967_296 + low;
};

const hasZip64NonSentinelMismatch = (std, z64) =>
  (std.diskNumber !== UINT16_MAX && std.diskNumber !== z64.diskNumber) ||
  (std.cdStartDisk !== UINT16_MAX && std.cdStartDisk !== z64.cdStartDisk) ||
  (std.diskEntries !== UINT16_MAX && std.diskEntries !== z64.diskEntries) ||
  (std.totalEntries !== UINT16_MAX && std.totalEntries !== z64.totalEntries) ||
  (std.cdSize !== UINT32_MAX && std.cdSize !== z64.cdSize) ||
  (std.cdOffset !== UINT32_MAX && std.cdOffset !== z64.cdOffset);

const resolveOuterZip64Eocd = (buffer, eocdOffset, std) => {
  const zip64LocatorOffset = eocdOffset - 20;
  const locatorStartDisk = buffer.readUInt32LE(zip64LocatorOffset + 4);
  const zip64EocdOffset = readU64Safe(buffer, zip64LocatorOffset + 8);
  const locatorTotalDisks = buffer.readUInt32LE(zip64LocatorOffset + 16);

  if (locatorStartDisk !== 0 || locatorTotalDisks > 1) {
    throw new Error(
      `Error 103: Multi-disk ZIP64 archive is not supported (start disk ${locatorStartDisk}, total disks ${locatorTotalDisks}).`
    );
  }

  if (
    zip64EocdOffset + 56 > buffer.byteLength ||
    buffer.readUInt32LE(zip64EocdOffset) !== ZIP64_EOCD_SIGNATURE
  ) {
    throw new Error(
      `Error 103: Invalid ZIP64 archive: ZIP64 EOCD Locator at byte ${zip64LocatorOffset} points to an invalid ZIP64 EOCD record offset (${zip64EocdOffset}).`
    );
  }

  const zip64EocdRecordSize = readU64Safe(buffer, zip64EocdOffset + 4);
  const zip64EocdEnd = zip64EocdOffset + 12 + zip64EocdRecordSize;

  if (zip64EocdRecordSize < 44 || zip64EocdEnd !== zip64LocatorOffset) {
    throw new Error(
      `Error 103: Invalid ZIP64 archive: ZIP64 End of Central Directory record ends at byte ${zip64EocdEnd} instead of ZIP64 EOCD Locator offset ${zip64LocatorOffset}.`
    );
  }

  const z64 = {
    cdOffset: readU64Safe(buffer, zip64EocdOffset + 48),
    cdSize: readU64Safe(buffer, zip64EocdOffset + 40),
    cdStartDisk: buffer.readUInt32LE(zip64EocdOffset + 20),
    diskEntries: readU64Safe(buffer, zip64EocdOffset + 24),
    diskNumber: buffer.readUInt32LE(zip64EocdOffset + 16),
    totalEntries: readU64Safe(buffer, zip64EocdOffset + 32),
  };

  if (z64.diskNumber !== 0 || z64.cdStartDisk !== 0) {
    throw new Error(
      `Error 103: Multi-disk ZIP64 archive is not supported (disk ${z64.diskNumber}, CD start disk ${z64.cdStartDisk}).`
    );
  }

  if (hasZip64NonSentinelMismatch(std, z64)) {
    throw new Error(
      "Error 103: Invalid ZIP64 archive: ZIP64 End of Central Directory disagrees with non-sentinel standard EOCD fields (dual-CD ZIP64 polyglot archive)."
    );
  }

  return {
    cdOffset: z64.cdOffset,
    cdSize: z64.cdSize,
    diskEntries: z64.diskEntries,
    expectedCdEnd: zip64EocdOffset,
    totalEntries: z64.totalEntries,
  };
};

const applyZip64ExtraFields = (buffer, extraStart, extraLen, sizes) => {
  let cursor = extraStart;
  const extraEnd = extraStart + extraLen;

  while (cursor + 4 <= extraEnd) {
    const headerId = buffer.readUInt16LE(cursor);
    const dataSize = buffer.readUInt16LE(cursor + 2);
    const fieldStart = cursor + 4;
    const fieldEnd = fieldStart + dataSize;

    if (fieldEnd > extraEnd) {
      return false;
    }

    if (headerId === ZIP64_EXTRA_ID) {
      let fieldCursor = fieldStart;

      if (
        sizes.uncompressedSize === UINT32_MAX &&
        fieldCursor + 8 <= fieldEnd
      ) {
        sizes.uncompressedSize = readU64Safe(buffer, fieldCursor);
        fieldCursor += 8;
      }

      if (sizes.compressedSize === UINT32_MAX && fieldCursor + 8 <= fieldEnd) {
        sizes.compressedSize = readU64Safe(buffer, fieldCursor);
        fieldCursor += 8;
      }

      if (
        sizes.localHeaderOffset === UINT32_MAX &&
        fieldCursor + 8 <= fieldEnd
      ) {
        sizes.localHeaderOffset = readU64Safe(buffer, fieldCursor);
      }

      return true;
    }

    cursor = fieldEnd;
  }

  return false;
};

const matchesU64 = (buffer, offset, expected) => {
  if (!Number.isSafeInteger(expected) || expected < 0) {
    return false;
  }

  const expectedHigh = Math.floor(expected / 4_294_967_296);
  const expectedLow = expected - expectedHigh * 4_294_967_296;

  return (
    buffer.readUInt32LE(offset) === expectedLow &&
    buffer.readUInt32LE(offset + 4) === expectedHigh
  );
};

const isMatchingDataDescriptor = (buffer, offset, length, span, allowZip64) => {
  if (offset + length > buffer.byteLength) {
    return false;
  }

  if (length === 12) {
    return (
      buffer.readUInt32LE(offset) === span.cdCrc32 &&
      buffer.readUInt32LE(offset + 4) === span.cdCompressedSize &&
      buffer.readUInt32LE(offset + 8) === span.cdUncompressedSize
    );
  }

  if (length === 16) {
    return (
      buffer.readUInt32LE(offset) === ZIP_DATA_DESCRIPTOR_SIGNATURE &&
      buffer.readUInt32LE(offset + 4) === span.cdCrc32 &&
      buffer.readUInt32LE(offset + 8) === span.cdCompressedSize &&
      buffer.readUInt32LE(offset + 12) === span.cdUncompressedSize
    );
  }

  if (allowZip64 && length === 20) {
    return (
      buffer.readUInt32LE(offset) === span.cdCrc32 &&
      matchesU64(buffer, offset + 4, span.cdCompressedSize) &&
      matchesU64(buffer, offset + 12, span.cdUncompressedSize)
    );
  }

  if (allowZip64 && length === 24) {
    return (
      buffer.readUInt32LE(offset) === ZIP_DATA_DESCRIPTOR_SIGNATURE &&
      buffer.readUInt32LE(offset + 4) === span.cdCrc32 &&
      matchesU64(buffer, offset + 8, span.cdCompressedSize) &&
      matchesU64(buffer, offset + 16, span.cdUncompressedSize)
    );
  }

  return false;
};

const validateZipEntryLayout = (buffer, spans, cdOffset, allowZip64) => {
  if (spans.length === 0) {
    if (cdOffset !== 0) {
      return `Leading ${cdOffset} byte(s) before Central Directory (SFX prefix / prepended payload) are forbidden.`;
    }

    return null;
  }

  const sorted = [...spans].toSorted(
    (a, b) => a.start - b.start || a.dataEnd - b.dataEnd
  );

  if (sorted[0].start !== 0) {
    return `Leading ${sorted[0].start} byte(s) before first Local File Header (SFX prefix / prepended payload) are forbidden.`;
  }

  for (let i = 0; i < sorted.length; i += 1) {
    const current = sorted[i];
    const nextStart = i + 1 < sorted.length ? sorted[i + 1].start : cdOffset;

    if (nextStart < current.dataEnd) {
      return `Overlapping Local File Header or payload bytes detected at byte ${nextStart} (previous entry ends at byte ${current.dataEnd}).`;
    }

    const gapLen = nextStart - current.dataEnd;

    if (gapLen === 0) {
      continue;
    }

    if (
      !current.hasDataDescriptor ||
      !isMatchingDataDescriptor(
        buffer,
        current.dataEnd,
        gapLen,
        current,
        allowZip64
      )
    ) {
      return `Unaccounted ${gapLen} inter-entry gap byte(s) detected between byte ${current.dataEnd} and byte ${nextStart}.`;
    }
  }

  return null;
};

const ZIP_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);

  for (let i = 0; i < 256; i += 1) {
    let crc = i;

    for (let j = 0; j < 8; j += 1) {
      crc = (crc & 1) !== 0 ? 0xed_b8_83_20 ^ (crc >>> 1) : crc >>> 1;
    }

    table[i] = crc >>> 0;
  }

  return table;
})();

const computeZipCrc32 = (bytes) => {
  let crc = 0xff_ff_ff_ff;

  for (const byte of bytes) {
    crc = ZIP_CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }

  return (crc ^ 0xff_ff_ff_ff) >>> 0;
};

const createArchiveLimitError = (message) => {
  const error = new Error(`ARCHIVE_LIMIT_EXCEEDED: ${message}`);
  error.code = "ARCHIVE_LIMIT_EXCEEDED";

  return error;
};

const findEocdOffset = (buffer) => {
  const minOffset = Math.max(
    0,
    buffer.byteLength - 22 - ZIP_MAX_COMMENT_LENGTH
  );

  for (let offset = buffer.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) {
      const commentLength = buffer.readUInt16LE(offset + 20);

      if (offset + 22 + commentLength === buffer.byteLength) {
        return offset;
      }
    }
  }

  return -1;
};

const hasUnsafeZipPath = (entryName) => {
  if (
    entryName.includes("\0") ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(entryName)
  ) {
    return true;
  }

  const normalized = entryName.replaceAll("\\", "/");

  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) {
    return true;
  }

  return normalized.split("/").some((segment) => segment === "..");
};

const isZipHeaderEncrypted = (flags, method) =>
  (flags & ZIP_ENCRYPTED_FLAG) !== 0 ||
  (flags & ZIP_STRONG_ENCRYPTED_FLAG) !== 0 ||
  method === ZIP_WINZIP_AES_METHOD;

const hasZip64ExtraField = (buffer, extraStart, extraLen) => {
  let cursor = extraStart;
  const extraEnd = extraStart + extraLen;

  while (cursor + 4 <= extraEnd) {
    const headerId = buffer.readUInt16LE(cursor);
    const dataSize = buffer.readUInt16LE(cursor + 2);
    const fieldEnd = cursor + 4 + dataSize;

    if (fieldEnd > extraEnd) {
      return false;
    }

    if (headerId === ZIP64_EXTRA_ID) {
      return true;
    }

    cursor = fieldEnd;
  }

  return false;
};

const findEmbeddedEocdInComment = (buffer, start, end) => {
  for (let pos = start; pos <= end - 4; pos += 1) {
    if (buffer.readUInt32LE(pos) === ZIP_EOCD_SIGNATURE) {
      return pos;
    }
  }

  return -1;
};

export const readZipEntries = (
  rawBytes,
  {
    maxEntries = MAX_ARCHIVE_ENTRIES,
    maxSingleFileBytes = MAX_SINGLE_FILE_BYTES,
    maxUncompressedBytes = MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  } = {}
) => {
  const buffer = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);

  if (buffer.byteLength < 22) {
    throw new Error(
      `Invalid ZIP archive: file is too small (${buffer.byteLength} bytes; minimum 22 bytes required) to contain an EOCD header. Provide a valid .zip DORA RoI package containing META-INF/reportPackage.json and reports/.`
    );
  }

  const eocdOffset = findEocdOffset(buffer);

  if (eocdOffset === -1) {
    throw new Error(
      "Invalid ZIP archive: End of Central Directory (EOCD) record (PK\\x05\\x06) not found. Ensure the target is a standard uncorrupted .zip archive."
    );
  }

  const eocdCommentLength = buffer.readUInt16LE(eocdOffset + 20);
  const eocdEnd = eocdOffset + 22 + eocdCommentLength;

  if (findEmbeddedEocdInComment(buffer, eocdOffset + 22, eocdEnd) !== -1) {
    throw new Error(
      "Error 103: Invalid ZIP archive: EOCD comment embeds a trailing EOCD signature (Comment-EOCD polyglot)."
    );
  }

  const stdEocd = {
    cdOffset: buffer.readUInt32LE(eocdOffset + 16),
    cdSize: buffer.readUInt32LE(eocdOffset + 12),
    cdStartDisk: buffer.readUInt16LE(eocdOffset + 6),
    diskEntries: buffer.readUInt16LE(eocdOffset + 8),
    diskNumber: buffer.readUInt16LE(eocdOffset + 4),
    totalEntries: buffer.readUInt16LE(eocdOffset + 10),
  };

  const hasZip64Locator =
    eocdOffset >= 20 &&
    buffer.readUInt32LE(eocdOffset - 20) === ZIP64_LOCATOR_SIGNATURE;

  let diskEntries;
  let totalEntries;
  let cdSize;
  let cdOffset;
  let expectedCdEnd;

  if (hasZip64Locator) {
    const resolved = resolveOuterZip64Eocd(buffer, eocdOffset, stdEocd);
    diskEntries = resolved.diskEntries;
    totalEntries = resolved.totalEntries;
    cdSize = resolved.cdSize;
    cdOffset = resolved.cdOffset;
    expectedCdEnd = resolved.expectedCdEnd;
  } else {
    if (stdEocd.diskNumber !== 0 || stdEocd.cdStartDisk !== 0) {
      throw new Error("Multi-disk ZIP archives are not supported.");
    }

    if (
      stdEocd.diskEntries === UINT16_MAX ||
      stdEocd.totalEntries === UINT16_MAX ||
      stdEocd.cdSize === UINT32_MAX ||
      stdEocd.cdOffset === UINT32_MAX
    ) {
      throw new Error(
        "Error 103: Invalid ZIP64 archive: EOCD contains ZIP64 sentinel values without a valid ZIP64 EOCD Locator."
      );
    }

    diskEntries = stdEocd.diskEntries;
    totalEntries = stdEocd.totalEntries;
    cdSize = stdEocd.cdSize;
    cdOffset = stdEocd.cdOffset;
    expectedCdEnd = eocdOffset;
  }

  if (diskEntries !== totalEntries) {
    throw new Error(
      `Error 103: Invalid ZIP archive: EOCD disk entry count (${diskEntries}) disagrees with total entry count (${totalEntries}).`
    );
  }

  if (totalEntries > maxEntries) {
    throw createArchiveLimitError(
      `Archive exceeds maximum entry limit of ${maxEntries} files (found ${totalEntries}).`
    );
  }

  const cdEnd = cdOffset + cdSize;

  if (cdOffset > buffer.byteLength || cdEnd !== expectedCdEnd) {
    throw new Error(
      `Error 103: Invalid ZIP archive: Central Directory end (${cdEnd}) does not match EOCD offset (${expectedCdEnd}), indicating hidden or shifted bytes.`
    );
  }

  const entries = [];
  const entrySpans = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdEnd) {
      throw new Error(
        "Error 103: Invalid ZIP archive: truncated Central Directory entry."
      );
    }

    if (buffer.readUInt32LE(cursor) !== ZIP_CD_SIGNATURE) {
      throw new Error(
        `Error 103: Invalid ZIP archive: bad Central Directory signature at entry ${i + 1}.`
      );
    }

    const flags = buffer.readUInt16LE(cursor + 8);
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const cdCrc32 = buffer.readUInt32LE(cursor + 16);
    const cdSizes = {
      compressedSize: buffer.readUInt32LE(cursor + 20),
      localHeaderOffset: buffer.readUInt32LE(cursor + 42),
      uncompressedSize: buffer.readUInt32LE(cursor + 24),
    };
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalFileAttributes = buffer.readUInt32LE(cursor + 38);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLength;

    if (nameEnd + extraLength + commentLength > cdEnd) {
      throw new Error(
        "Error 103: Invalid ZIP archive: truncated entry metadata."
      );
    }

    const hasCdSentinel =
      cdSizes.compressedSize === UINT32_MAX ||
      cdSizes.uncompressedSize === UINT32_MAX ||
      cdSizes.localHeaderOffset === UINT32_MAX;

    if (hasCdSentinel) {
      const resolvedZ64 = applyZip64ExtraFields(
        buffer,
        nameEnd,
        extraLength,
        cdSizes
      );

      if (
        !resolvedZ64 ||
        cdSizes.compressedSize === UINT32_MAX ||
        cdSizes.uncompressedSize === UINT32_MAX ||
        cdSizes.localHeaderOffset === UINT32_MAX
      ) {
        throw new Error(
          "Error 103: Invalid ZIP64 archive: missing or truncated ZIP64 extra field for sentinel Central Directory values."
        );
      }
    }

    const { compressedSize, localHeaderOffset, uncompressedSize } = cdSizes;
    const nameBytes = buffer.subarray(nameStart, nameEnd);
    const isUtf8Name = (flags & ZIP_UTF8_FLAG) !== 0;
    const decodedName = decodeZipEntryName(nameBytes, isUtf8Name);
    const { rawName } = decodedName;
    const safeName = sanitizeZipInnerName(rawName, 120);

    cursor = nameEnd + extraLength + commentLength;

    if (decodedName.invalidUtf8) {
      throw new Error(
        `Error 103: Invalid ZIP archive: entry "${safeName}" declares UTF-8 filename flag (bit 11) but contains invalid UTF-8 bytes.`
      );
    }

    const forbiddenUnixFileType = getForbiddenZipUnixFileType(
      externalFileAttributes
    );

    if (forbiddenUnixFileType !== null) {
      throw new Error(
        `Error 103: Invalid ZIP archive: archive entry "${safeName}" is a forbidden Unix ${forbiddenUnixFileType}.`
      );
    }

    if (hasUnsafeZipPath(rawName)) {
      throw new Error(
        `Security error: ZIP entry "${safeName}" attempts path traversal outside the archive root or contains forbidden control characters.`
      );
    }

    const isDirectory = rawName.endsWith("/") || rawName.endsWith("\\");

    if (
      !isDirectory &&
      (uncompressedSize > maxSingleFileBytes ||
        (compressionMethod === 0 && compressedSize > maxSingleFileBytes))
    ) {
      throw createArchiveLimitError(
        `Archive entry "${safeName}" exceeds maximum single-file limit of ${Math.round(maxSingleFileBytes / (1024 * 1024))} MB.`
      );
    }

    const remainingBudget = maxUncompressedBytes - totalUncompressed;

    if (
      !isDirectory &&
      (remainingBudget < 0 ||
        uncompressedSize > remainingBudget ||
        (compressionMethod === 0 && compressedSize > remainingBudget))
    ) {
      throw createArchiveLimitError(
        `Archive exceeds maximum total uncompressed size limit of ${Math.round(maxUncompressedBytes / (1024 * 1024))} MB.`
      );
    }

    if (localHeaderOffset + 30 > buffer.byteLength) {
      throw new Error(
        `Error 103: Invalid ZIP archive: local header offset out of bounds for "${safeName}".`
      );
    }

    if (buffer.readUInt32LE(localHeaderOffset) !== ZIP_LFH_SIGNATURE) {
      throw new Error(
        `Error 103: Invalid ZIP archive: invalid Local File Header signature for "${safeName}".`
      );
    }

    const lfhFlags = buffer.readUInt16LE(localHeaderOffset + 6);
    const lfhMethod = buffer.readUInt16LE(localHeaderOffset + 8);
    const cdEncrypted = isZipHeaderEncrypted(flags, compressionMethod);
    const lfhEncrypted = isZipHeaderEncrypted(lfhFlags, lfhMethod);

    if (cdEncrypted || lfhEncrypted) {
      throw new Error(
        cdEncrypted === lfhEncrypted
          ? `Error 103: Invalid ZIP archive: entry "${safeName}" is encrypted (general-purpose bit 0/6 or WinZip AES method 99); encrypted archives are forbidden.`
          : `Error 103: Invalid ZIP archive: header encryption mismatch between Local File Header and Central Directory for "${safeName}".`
      );
    }

    const lfhCrc32 = buffer.readUInt32LE(localHeaderOffset + 14);
    const lfhSizes = {
      compressedSize: buffer.readUInt32LE(localHeaderOffset + 18),
      uncompressedSize: buffer.readUInt32LE(localHeaderOffset + 22),
    };
    const lfhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const lfhNameStart = localHeaderOffset + 30;
    const lfhExtraStart = lfhNameStart + lfhNameLen;
    const dataStart = lfhExtraStart + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;

    if (dataStart > buffer.byteLength || dataEnd > buffer.byteLength) {
      throw new Error(
        `Error 103: Invalid ZIP archive: compressed payload out of bounds for "${safeName}".`
      );
    }

    if (
      lfhSizes.compressedSize === UINT32_MAX ||
      lfhSizes.uncompressedSize === UINT32_MAX
    ) {
      const resolvedLfhZ64 = applyZip64ExtraFields(
        buffer,
        lfhExtraStart,
        lfhExtraLen,
        lfhSizes
      );

      if (
        !resolvedLfhZ64 ||
        lfhSizes.compressedSize === UINT32_MAX ||
        lfhSizes.uncompressedSize === UINT32_MAX
      ) {
        throw new Error(
          `Error 103: Invalid ZIP64 archive: missing or truncated Local File Header ZIP64 extra field for "${safeName}".`
        );
      }
    }

    const lfhCompressedSize = lfhSizes.compressedSize;
    const lfhUncompressedSize = lfhSizes.uncompressedSize;

    if (lfhMethod !== compressionMethod) {
      throw new Error(
        `Error 103: Invalid ZIP archive: Local File Header compression method mismatch for "${safeName}".`
      );
    }

    const lfhNameBytes = buffer.subarray(
      lfhNameStart,
      lfhNameStart + lfhNameLen
    );

    if (Buffer.compare(lfhNameBytes, nameBytes) !== 0) {
      throw new Error(
        `Error 103: Invalid ZIP archive: Local File Header filename does not match Central Directory for "${safeName}".`
      );
    }

    const lfhIsUtf8 = (lfhFlags & ZIP_UTF8_FLAG) !== 0;

    if (lfhIsUtf8 !== isUtf8Name) {
      throw new Error(
        `Error 103: Invalid ZIP archive: Local File Header UTF-8 flag (bit 11) disagrees with Central Directory for "${safeName}".`
      );
    }

    const lfhHasDataDescriptor = (lfhFlags & ZIP_DATA_DESCRIPTOR_FLAG) !== 0;
    const cdHasDataDescriptor = (flags & ZIP_DATA_DESCRIPTOR_FLAG) !== 0;

    if (lfhHasDataDescriptor !== cdHasDataDescriptor) {
      throw new Error(
        `Error 103: Invalid ZIP archive: Local File Header data-descriptor flag (bit 3) disagrees with Central Directory for "${safeName}".`
      );
    }

    entrySpans.push({
      cdCompressedSize: compressedSize,
      cdCrc32,
      cdUncompressedSize: uncompressedSize,
      dataEnd,
      hasDataDescriptor: cdHasDataDescriptor,
      start: localHeaderOffset,
    });

    if (lfhHasDataDescriptor) {
      const allZero =
        lfhCrc32 === 0 && lfhCompressedSize === 0 && lfhUncompressedSize === 0;
      const allMatchCd =
        lfhCrc32 === cdCrc32 &&
        lfhCompressedSize === compressedSize &&
        lfhUncompressedSize === uncompressedSize;

      if (!allZero && !allMatchCd) {
        throw new Error(
          `Error 103: Invalid ZIP archive: Local File Header with data-descriptor bit 3 carries non-zero metadata disagreeing with Central Directory for "${safeName}".`
        );
      }
    } else if (
      lfhCompressedSize !== compressedSize ||
      lfhUncompressedSize !== uncompressedSize ||
      lfhCrc32 !== cdCrc32
    ) {
      throw new Error(
        `Error 103: Invalid ZIP archive: Local File Header metadata mismatch against Central Directory for "${safeName}".`
      );
    }

    if (isDirectory) {
      if (
        compressedSize !== 0 ||
        uncompressedSize !== 0 ||
        lfhCompressedSize !== 0 ||
        lfhUncompressedSize !== 0 ||
        cdCrc32 !== 0 ||
        lfhCrc32 !== 0 ||
        (compressionMethod !== 0 && compressionMethod !== 8)
      ) {
        throw new Error(
          `Error 103: Invalid ZIP archive: directory entry "${safeName}" carries non-zero payload or invalid metadata.`
        );
      }

      entries.push({
        bytes: new Uint8Array(0),
        isDirectory: true,
        rawPath: rawName,
      });
      continue;
    }

    const compressedSlice = buffer.subarray(dataStart, dataEnd);
    const entryBudget = Math.min(maxSingleFileBytes, remainingBudget);
    let data;

    if (compressionMethod === 0) {
      if (compressedSize !== uncompressedSize) {
        throw new Error(
          `Error 103: Invalid ZIP archive: stored entry "${safeName}" compressed size (${compressedSize}) does not match declared uncompressed size (${uncompressedSize}).`
        );
      }

      data = new Uint8Array(compressedSlice);
    } else if (compressionMethod === 8) {
      let inflatedResult;

      try {
        inflatedResult = inflateRawSync(compressedSlice, {
          info: true,
          maxOutputLength: Math.max(1, entryBudget),
        });
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          error.code === "ERR_BUFFER_TOO_LARGE"
        ) {
          if (remainingBudget < maxSingleFileBytes) {
            throw createArchiveLimitError(
              `Archive exceeds maximum total uncompressed size limit of ${Math.round(maxUncompressedBytes / (1024 * 1024))} MB.`
            );
          }

          throw createArchiveLimitError(
            `Archive entry "${safeName}" exceeds maximum single-file limit of ${Math.round(maxSingleFileBytes / (1024 * 1024))} MB.`
          );
        }

        throw error;
      }

      if (inflatedResult.engine.bytesWritten !== compressedSlice.byteLength) {
        throw new Error(
          `Error 103: Invalid ZIP archive: trailing bytes after deflate stream in "${safeName}" (consumed ${inflatedResult.engine.bytesWritten} of ${compressedSlice.byteLength} bytes).`
        );
      }

      data = new Uint8Array(
        inflatedResult.buffer.buffer,
        inflatedResult.buffer.byteOffset,
        inflatedResult.buffer.byteLength
      );
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${compressionMethod} for "${safeName}". Only stored (0) and deflate (8) are supported.`
      );
    }

    if (data.byteLength > maxSingleFileBytes) {
      throw createArchiveLimitError(
        `Archive entry "${safeName}" exceeds maximum single-file limit of ${Math.round(maxSingleFileBytes / (1024 * 1024))} MB.`
      );
    }

    if (totalUncompressed + data.byteLength > maxUncompressedBytes) {
      throw createArchiveLimitError(
        `Archive exceeds maximum total uncompressed size limit of ${Math.round(maxUncompressedBytes / (1024 * 1024))} MB.`
      );
    }

    if (data.byteLength !== uncompressedSize) {
      throw new Error(
        `Error 103: Invalid ZIP archive: actual decompressed size (${data.byteLength}) does not match declared uncompressed size (${uncompressedSize}) for "${safeName}".`
      );
    }

    const actualCrc32 = computeZipCrc32(data);

    if (actualCrc32 !== cdCrc32) {
      throw new Error(
        `Error 103: Invalid ZIP archive: CRC32 mismatch for "${safeName}" (expected 0x${cdCrc32.toString(16)}, got 0x${actualCrc32.toString(16)}).`
      );
    }

    totalUncompressed += data.byteLength;

    entries.push({ bytes: data, isDirectory: false, rawPath: rawName });
  }

  if (cursor !== cdEnd) {
    throw new Error(
      `Error 103: Invalid ZIP archive: Central Directory parsed byte range (${cursor - cdOffset} bytes) disagrees with declared Central Directory size (${cdSize} bytes).`
    );
  }

  const layoutError = validateZipEntryLayout(
    buffer,
    entrySpans,
    cdOffset,
    true
  );

  if (layoutError !== null) {
    throw new Error(`Error 103: Invalid ZIP archive: ${layoutError}`);
  }

  return entries;
};

const sanitizeZipInnerName = (raw, maxLen = 80) => {
  const cleaned = stripDiagnosticControlChars(raw)
    .replaceAll(/\s+/gu, " ")
    .trim();

  return truncateWellFormed(cleaned, maxLen);
};

const isLocalFileHeaderMagic = (bytes) =>
  bytes.byteLength >= 4 &&
  bytes[0] === 0x50 &&
  bytes[1] === 0x4b &&
  bytes[2] === 0x03 &&
  bytes[3] === 0x04;

export const hasInnerZipMagicSignature = (bytes) =>
  bytes.byteLength >= 4 &&
  bytes[0] === 0x50 &&
  bytes[1] === 0x4b &&
  ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
    (bytes[2] === 0x05 && bytes[3] === 0x06) ||
    (bytes[2] === 0x07 && bytes[3] === 0x08));

export const createAttachmentZipBudget = () => ({
  remainingEntries: MAX_TOTAL_ATTACHMENT_ZIP_ENTRIES,
  remainingUncompressedBytes: MAX_ATTACHMENT_ZIP_UNCOMPRESSED_BYTES,
  remainingZipCount: MAX_ATTACHMENT_ZIP_COUNT,
});

const findAttachmentEocdOffset = (buffer) => {
  const minOffset = Math.max(
    0,
    buffer.byteLength - 22 - ZIP_MAX_COMMENT_LENGTH
  );
  let fallback = -1;

  for (let offset = buffer.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) {
      const commentLength = buffer.readUInt16LE(offset + 20);

      if (offset + 22 + commentLength === buffer.byteLength) {
        return offset;
      }

      if (fallback === -1) {
        fallback = offset;
      }
    }
  }

  return fallback;
};

const findAttachmentEocdInfo = (buffer, normalizedPath) => {
  if (buffer.byteLength < 22) {
    return {
      issue: {
        detail: "Invalid attachment ZIP: file is too small to contain EOCD.",
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const eocdOffset = findAttachmentEocdOffset(buffer);

  if (eocdOffset === -1) {
    return {
      issue: {
        detail:
          "Invalid attachment ZIP: End of Central Directory (EOCD) not found.",
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const commentLength = buffer.readUInt16LE(eocdOffset + 20);
  const eocdEnd = eocdOffset + 22 + commentLength;

  if (eocdEnd !== buffer.byteLength) {
    return {
      issue: {
        detail: `Attachment ZIP EOCD ends at byte ${eocdEnd} instead of archive end (${buffer.byteLength}), indicating trailing bytes.`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  if (findEmbeddedEocdInComment(buffer, eocdOffset + 22, eocdEnd) !== -1) {
    return {
      issue: {
        detail:
          "Attachment ZIP EOCD comment embeds a trailing EOCD signature (Comment-EOCD polyglot).",
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buffer.readUInt16LE(eocdOffset + 6);
  const cdDiskEntryCount = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdStartDisk !== 0) {
    return {
      issue: {
        detail: "Multi-disk attachment ZIP archives are forbidden.",
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const hasZip64Locator =
    eocdOffset >= 20 &&
    buffer.readUInt32LE(eocdOffset - 20) === ZIP64_LOCATOR_SIGNATURE;

  if (
    hasZip64Locator ||
    totalEntries === 0xffff ||
    cdDiskEntryCount === 0xffff ||
    cdSize === 0xffff_ffff ||
    cdOffset === 0xffff_ffff
  ) {
    return {
      issue: {
        detail: "ZIP64 attachment archives are not supported.",
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  if (cdDiskEntryCount !== totalEntries) {
    return {
      issue: {
        detail: `Attachment ZIP EOCD disk entry count (${cdDiskEntryCount}) disagrees with total entry count (${totalEntries}).`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const cdEnd = cdOffset + cdSize;

  if (cdOffset > buffer.byteLength || cdEnd !== eocdOffset) {
    return {
      issue: {
        detail: `Attachment ZIP Central Directory end (${cdEnd}) does not match EOCD offset (${eocdOffset}), indicating hidden or shifted bytes.`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  return { eocd: { cdEnd, cdOffset, totalEntries } };
};

const parseAttachmentCdRecord = (
  buffer,
  cursor,
  cdEnd,
  index,
  normalizedPath
) => {
  if (cursor + 46 > cdEnd) {
    return {
      issue: {
        detail:
          "Attachment ZIP Central Directory entry extends past declared Central Directory end.",
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  if (buffer.readUInt32LE(cursor) !== ZIP_CD_SIGNATURE) {
    return {
      issue: {
        detail: `Invalid attachment ZIP Central Directory signature at entry ${index + 1}.`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const cdFlags = buffer.readUInt16LE(cursor + 8);
  const cdMethod = buffer.readUInt16LE(cursor + 10);
  const cdCrc32 = buffer.readUInt32LE(cursor + 16);
  const cdCompressedSize = buffer.readUInt32LE(cursor + 20);
  const cdUncompressedSize = buffer.readUInt32LE(cursor + 24);
  const nameLen = buffer.readUInt16LE(cursor + 28);
  const extraLen = buffer.readUInt16LE(cursor + 30);
  const commentLen = buffer.readUInt16LE(cursor + 32);
  const externalFileAttributes = buffer.readUInt32LE(cursor + 38);
  const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
  const nameStart = cursor + 46;
  const nameEnd = nameStart + nameLen;
  const nextCursor = nameEnd + extraLen + commentLen;

  if (nextCursor > cdEnd) {
    return {
      issue: {
        detail:
          "Attachment ZIP Central Directory metadata extends past Central Directory end.",
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  if (
    cdCompressedSize === 0xffff_ffff ||
    cdUncompressedSize === 0xffff_ffff ||
    localHeaderOffset === 0xffff_ffff ||
    hasZip64ExtraField(buffer, nameEnd, extraLen)
  ) {
    return {
      issue: {
        detail: "ZIP64 attachment archives are not supported.",
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const nameBytes = buffer.subarray(nameStart, nameEnd);
  const isUtf8Name = (cdFlags & ZIP_UTF8_FLAG) !== 0;
  const decodedName = decodeZipEntryName(nameBytes, isUtf8Name);
  const { rawName } = decodedName;
  const safeInnerName = sanitizeZipInnerName(rawName);

  if (decodedName.invalidUtf8) {
    return {
      issue: {
        detail: `Inner entry "${safeInnerName}" declares UTF-8 filename flag (bit 11) but contains invalid UTF-8 bytes.`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const forbiddenUnixFileType = getForbiddenZipUnixFileType(
    externalFileAttributes
  );

  if (forbiddenUnixFileType !== null) {
    return {
      issue: {
        detail: `Inner entry "${safeInnerName}" is a forbidden Unix ${forbiddenUnixFileType}.`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  return {
    record: {
      cdCompressedSize,
      cdCrc32,
      cdFlags,
      cdMethod,
      cdUncompressedSize,
      localHeaderOffset,
      nameBytes,
      nextCursor,
      rawName,
      safeInnerName,
    },
  };
};

const validateAttachmentDirectoryEntry = ({
  lfhCompressedSize,
  lfhCrc32,
  lfhUncompressedSize,
  normalizedPath,
  record,
}) => {
  const trimmedBase = record.rawName.replace(/[\\/]+$/u, "").trim();

  if (
    record.cdCompressedSize !== 0 ||
    record.cdUncompressedSize !== 0 ||
    lfhCompressedSize !== 0 ||
    lfhUncompressedSize !== 0 ||
    record.cdCrc32 !== 0 ||
    lfhCrc32 !== 0 ||
    (record.cdMethod !== 0 && record.cdMethod !== 8) ||
    /\.zip$/iu.test(trimmedBase)
  ) {
    return {
      detail: `Directory entry "${record.safeInnerName}" inside attachment ZIP carries non-zero payload, invalid metadata, or a forbidden .zip/ directory name.`,
      kind: "malformed_or_hostile_zip",
      path: normalizedPath,
    };
  }

  return null;
};

const inspectAttachmentEntryPayload = ({
  budget,
  compressedSlice,
  depth,
  normalizedPath,
  record,
  remainingBytes,
  requireOoxmlXlsx,
}) => {
  const effectiveRemainingBytes = Math.min(
    remainingBytes,
    budget.remainingUncompressedBytes
  );

  if (record.cdUncompressedSize > effectiveRemainingBytes) {
    return {
      actualBytesCount: 0,
      issue: {
        detail: `Attachment ZIP archives exceed maximum total uncompressed size limit of ${Math.round(MAX_ATTACHMENT_ZIP_UNCOMPRESSED_BYTES / (1024 * 1024))} MB.`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  if (
    record.cdUncompressedSize > 1024 &&
    (record.cdCompressedSize === 0 ||
      record.cdUncompressedSize / record.cdCompressedSize >
        MAX_ATTACHMENT_ZIP_RATIO)
  ) {
    return {
      actualBytesCount: 0,
      issue: {
        detail: `Inner entry "${record.safeInnerName}" exceeds maximum ${MAX_ATTACHMENT_ZIP_RATIO}:1 compression ratio (possible ZIP bomb).`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  let data;

  if (record.cdMethod === 0) {
    if (record.cdCompressedSize !== record.cdUncompressedSize) {
      return {
        actualBytesCount: 0,
        issue: {
          detail: `Stored inner entry "${record.safeInnerName}" has mismatched compressed and uncompressed sizes.`,
          kind: "malformed_or_hostile_zip",
          path: normalizedPath,
        },
      };
    }

    budget.remainingUncompressedBytes = Math.max(
      0,
      budget.remainingUncompressedBytes - compressedSlice.byteLength
    );
    data = new Uint8Array(compressedSlice);
  } else if (record.cdMethod === 8) {
    const inflateLimit = Math.min(
      effectiveRemainingBytes,
      record.cdUncompressedSize
    );
    let inflatedResult;

    try {
      inflatedResult = inflateRawSync(compressedSlice, {
        info: true,
        maxOutputLength: Math.max(1, inflateLimit),
      });
    } catch (error) {
      const isTooLarge =
        error &&
        typeof error === "object" &&
        error.code === "ERR_BUFFER_TOO_LARGE";

      budget.remainingUncompressedBytes = Math.max(
        0,
        budget.remainingUncompressedBytes - inflateLimit
      );

      return {
        actualBytesCount: 0,
        issue: {
          detail: isTooLarge
            ? `Inner entry "${record.safeInnerName}" exceeds declared or maximum uncompressed size limit (possible ZIP bomb).`
            : `Corrupt DEFLATE stream in inner entry "${record.safeInnerName}".`,
          kind: "malformed_or_hostile_zip",
          path: normalizedPath,
        },
      };
    }

    budget.remainingUncompressedBytes = Math.max(
      0,
      budget.remainingUncompressedBytes - inflatedResult.buffer.byteLength
    );

    if (inflatedResult.engine.bytesWritten !== compressedSlice.byteLength) {
      return {
        actualBytesCount: inflatedResult.buffer.byteLength,
        issue: {
          detail: `Trailing bytes after DEFLATE stream in inner entry "${record.safeInnerName}".`,
          kind: "malformed_or_hostile_zip",
          path: normalizedPath,
        },
      };
    }

    data = new Uint8Array(
      inflatedResult.buffer.buffer,
      inflatedResult.buffer.byteOffset,
      inflatedResult.buffer.byteLength
    );
  } else {
    return {
      actualBytesCount: 0,
      issue: {
        detail: `Unsupported compression method (${record.cdMethod}) on inner entry "${record.safeInnerName}".`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  if (
    data.byteLength > 1024 &&
    (compressedSlice.byteLength === 0 ||
      data.byteLength / compressedSlice.byteLength > MAX_ATTACHMENT_ZIP_RATIO)
  ) {
    return {
      actualBytesCount: data.byteLength,
      issue: {
        detail: `Inner entry "${record.safeInnerName}" exceeds maximum ${MAX_ATTACHMENT_ZIP_RATIO}:1 compression ratio (possible ZIP bomb).`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  if (data.byteLength !== record.cdUncompressedSize) {
    return {
      actualBytesCount: data.byteLength,
      issue: {
        detail: `Inner entry "${record.safeInnerName}" decompressed size (${data.byteLength}) disagrees with header (${record.cdUncompressedSize}).`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  if (computeZipCrc32(data) !== record.cdCrc32) {
    return {
      actualBytesCount: data.byteLength,
      issue: {
        detail: `CRC-32 mismatch on inner entry "${record.safeInnerName}".`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  if (hasInnerZipMagicSignature(data)) {
    const isInnerXlsxCandidate =
      !requireOoxmlXlsx &&
      depth === 0 &&
      /\.xlsx$/iu.test(record.rawName.trim());

    if (isInnerXlsxCandidate && isLocalFileHeaderMagic(data)) {
      const xlsxIssues = inspectAttachmentZipBytes(
        data,
        normalizedPath,
        budget,
        depth + 1,
        true
      );

      if (xlsxIssues.length > 0) {
        return {
          actualBytesCount: data.byteLength,
          issue: xlsxIssues[0] ?? null,
        };
      }

      return { actualBytesCount: data.byteLength, issue: null };
    }

    return {
      actualBytesCount: data.byteLength,
      issue: {
        detail: `Inner entry "${record.safeInnerName}" begins with a ZIP archive signature (PK\\x03\\x04 / PK\\x05\\x06 / PK\\x07\\x08); nested ZIPs are forbidden.`,
        kind: "nested_zip",
        path: normalizedPath,
      },
    };
  }

  return { actualBytesCount: data.byteLength, issue: null };
};

const inspectSingleAttachmentEntry = ({
  budget,
  buffer,
  depth,
  normalizedPath,
  record,
  remainingBytes,
  requireOoxmlXlsx,
}) => {
  if (hasUnsafeZipPath(record.rawName)) {
    return {
      actualBytesCount: 0,
      issue: {
        detail: `Inner entry "${record.safeInnerName}" contains unsafe path traversal or absolute path.`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const { localHeaderOffset } = record;

  if (
    localHeaderOffset + 30 > buffer.byteLength ||
    buffer.readUInt32LE(localHeaderOffset) !== ZIP_LFH_SIGNATURE
  ) {
    return {
      actualBytesCount: 0,
      issue: {
        detail: `Invalid Local File Header for inner entry "${record.safeInnerName}".`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const lfhFlags = buffer.readUInt16LE(localHeaderOffset + 6);
  const lfhMethod = buffer.readUInt16LE(localHeaderOffset + 8);
  const cdEncrypted = isZipHeaderEncrypted(record.cdFlags, record.cdMethod);
  const lfhEncrypted = isZipHeaderEncrypted(lfhFlags, lfhMethod);

  if (cdEncrypted || lfhEncrypted) {
    return {
      actualBytesCount: 0,
      issue: {
        detail:
          cdEncrypted === lfhEncrypted
            ? `Inner entry "${record.safeInnerName}" is encrypted (general-purpose bit 0/6 or WinZip AES method 99).`
            : `Header encryption mismatch between Local File Header and Central Directory on inner entry "${record.safeInnerName}".`,
        kind: "encrypted_zip",
        path: normalizedPath,
      },
    };
  }

  const lfhCrc32 = buffer.readUInt32LE(localHeaderOffset + 14);
  const lfhCompressedSize = buffer.readUInt32LE(localHeaderOffset + 18);
  const lfhUncompressedSize = buffer.readUInt32LE(localHeaderOffset + 22);
  const lfhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
  const lfhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
  const lfhNameStart = localHeaderOffset + 30;
  const lfhExtraStart = lfhNameStart + lfhNameLen;
  const dataStart = lfhExtraStart + lfhExtraLen;
  const dataEnd = dataStart + record.cdCompressedSize;

  if (dataStart > buffer.byteLength || dataEnd > buffer.byteLength) {
    return {
      actualBytesCount: 0,
      issue: {
        detail: `Inner entry "${record.safeInnerName}" payload extends past end of attachment ZIP.`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  if (
    lfhCompressedSize === 0xffff_ffff ||
    lfhUncompressedSize === 0xffff_ffff ||
    hasZip64ExtraField(buffer, lfhExtraStart, lfhExtraLen)
  ) {
    return {
      actualBytesCount: 0,
      issue: {
        detail: "ZIP64 attachment archives are not supported.",
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const lfhNameBytes = buffer.subarray(lfhNameStart, lfhExtraStart);
  const lfhIsUtf8 = (lfhFlags & ZIP_UTF8_FLAG) !== 0;
  const cdIsUtf8 = (record.cdFlags & ZIP_UTF8_FLAG) !== 0;
  const lfhHasDataDescriptor = (lfhFlags & ZIP_DATA_DESCRIPTOR_FLAG) !== 0;
  const cdHasDataDescriptor = (record.cdFlags & ZIP_DATA_DESCRIPTOR_FLAG) !== 0;
  const lfhDataDescriptorValid =
    (lfhCrc32 === 0 && lfhCompressedSize === 0 && lfhUncompressedSize === 0) ||
    (lfhCrc32 === record.cdCrc32 &&
      lfhCompressedSize === record.cdCompressedSize &&
      lfhUncompressedSize === record.cdUncompressedSize);

  if (
    Buffer.compare(lfhNameBytes, record.nameBytes) !== 0 ||
    lfhMethod !== record.cdMethod ||
    lfhIsUtf8 !== cdIsUtf8 ||
    lfhHasDataDescriptor !== cdHasDataDescriptor ||
    (lfhHasDataDescriptor
      ? !lfhDataDescriptorValid
      : lfhCompressedSize !== record.cdCompressedSize ||
        lfhUncompressedSize !== record.cdUncompressedSize ||
        lfhCrc32 !== record.cdCrc32)
  ) {
    return {
      actualBytesCount: 0,
      issue: {
        detail: `Local File Header disagrees with Central Directory on inner entry "${record.safeInnerName}".`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    };
  }

  const span = {
    cdCompressedSize: record.cdCompressedSize,
    cdCrc32: record.cdCrc32,
    cdUncompressedSize: record.cdUncompressedSize,
    dataEnd,
    hasDataDescriptor: cdHasDataDescriptor,
    start: localHeaderOffset,
  };

  if (record.rawName.endsWith("/") || record.rawName.endsWith("\\")) {
    return {
      actualBytesCount: 0,
      issue: validateAttachmentDirectoryEntry({
        lfhCompressedSize,
        lfhCrc32,
        lfhUncompressedSize,
        normalizedPath,
        record,
      }),
      span,
    };
  }

  if (/\.zip$/iu.test(record.rawName.trim())) {
    return {
      actualBytesCount: 0,
      issue: {
        detail: `Nested ZIP file "${record.safeInnerName}" found inside attachment archive (zip-in-zip is forbidden).`,
        kind: "nested_zip",
        path: normalizedPath,
      },
      span,
    };
  }

  const payloadResult = inspectAttachmentEntryPayload({
    budget,
    compressedSlice: buffer.subarray(dataStart, dataEnd),
    depth,
    normalizedPath,
    record,
    remainingBytes,
    requireOoxmlXlsx,
  });

  return { ...payloadResult, span };
};

export const inspectAttachmentZipBytes = (
  rawBytes,
  normalizedPath,
  budget = createAttachmentZipBudget(),
  depth = 0,
  requireOoxmlXlsx = false
) => {
  if (depth === 0) {
    if (budget.remainingZipCount <= 0) {
      return [
        {
          detail: `Package exceeds maximum limit of ${MAX_ATTACHMENT_ZIP_COUNT} attachment ZIP archives.`,
          kind: "malformed_or_hostile_zip",
          path: normalizedPath,
        },
      ];
    }

    budget.remainingZipCount -= 1;
  }

  const buffer = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);

  if (buffer.byteLength > MAX_ATTACHMENT_ZIP_COMPRESSED_BYTES) {
    return [
      {
        detail: `Attachment ZIP exceeds maximum compressed size limit of ${Math.round(MAX_ATTACHMENT_ZIP_COMPRESSED_BYTES / (1024 * 1024))} MB.`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    ];
  }

  const eocdResult = findAttachmentEocdInfo(buffer, normalizedPath);

  if (eocdResult.issue || !eocdResult.eocd) {
    return eocdResult.issue ? [eocdResult.issue] : [];
  }

  const { cdEnd, cdOffset, totalEntries } = eocdResult.eocd;

  if (totalEntries > MAX_ATTACHMENT_ZIP_ENTRIES) {
    return [
      {
        detail: `Attachment ZIP contains ${totalEntries} entries, exceeding the maximum limit of ${MAX_ATTACHMENT_ZIP_ENTRIES}.`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    ];
  }

  if (totalEntries > budget.remainingEntries) {
    return [
      {
        detail: `Attachment ZIP archives exceed maximum total inner entry limit of ${MAX_TOTAL_ATTACHMENT_ZIP_ENTRIES}.`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    ];
  }

  budget.remainingEntries -= totalEntries;

  let cursor = cdOffset;
  let totalUncompressed = 0;
  let hasContentTypesXml = false;
  let hasXlWorkbookXml = false;
  const entrySpans = [];

  for (let i = 0; i < totalEntries; i += 1) {
    const parsed = parseAttachmentCdRecord(
      buffer,
      cursor,
      cdEnd,
      i,
      normalizedPath
    );

    if (parsed.issue || !parsed.record) {
      return parsed.issue ? [parsed.issue] : [];
    }

    const { record } = parsed;
    cursor = record.nextCursor;

    const entryResult = inspectSingleAttachmentEntry({
      budget,
      buffer,
      depth,
      normalizedPath,
      record,
      remainingBytes: MAX_ATTACHMENT_ZIP_UNCOMPRESSED_BYTES - totalUncompressed,
      requireOoxmlXlsx,
    });

    if (entryResult.issue) {
      return [entryResult.issue];
    }

    if (entryResult.span) {
      entrySpans.push(entryResult.span);
    }

    if (!record.rawName.endsWith("/") && !record.rawName.endsWith("\\")) {
      const normalizedInner = record.rawName.replace(/^\.\//u, "");

      if (normalizedInner === "[Content_Types].xml") {
        hasContentTypesXml = true;
      } else if (normalizedInner === "xl/workbook.xml") {
        hasXlWorkbookXml = true;
      }
    }

    totalUncompressed += entryResult.actualBytesCount;
  }

  if (cursor !== cdEnd) {
    return [
      {
        detail:
          "Attachment ZIP Central Directory size disagrees with parsed entry bounds.",
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    ];
  }

  const layoutError = validateZipEntryLayout(
    buffer,
    entrySpans,
    cdOffset,
    false
  );

  if (layoutError !== null) {
    return [
      {
        detail: `Attachment ZIP layout error: ${layoutError}`,
        kind: "malformed_or_hostile_zip",
        path: normalizedPath,
      },
    ];
  }

  if (requireOoxmlXlsx && (!hasContentTypesXml || !hasXlWorkbookXml)) {
    return [
      {
        detail:
          depth === 0
            ? "Attachment .xlsx file lacks required OOXML workbook parts ([Content_Types].xml and xl/workbook.xml); malformed or disguised ZIP archives are forbidden."
            : "Inner .xlsx entry begins with a ZIP signature but lacks required OOXML workbook parts ([Content_Types].xml and xl/workbook.xml); disguised nested ZIPs are forbidden.",
        kind: depth === 0 ? "malformed_or_hostile_zip" : "nested_zip",
        path: normalizedPath,
      },
    ];
  }

  return [];
};
