import * as zlib from "zlib";

export interface XlsxWorkbookOptions {
  /** Worksheet tab name (truncated to Excel's 31-character limit, invalid chars stripped). */
  sheetName?: string;
  /** Freeze the top header row (`ySplit="1" state="frozen"`). Default: `true`. */
  freezeHeader?: boolean;
  /** Enable AutoFilter dropdowns across all header columns. Default: `true`. */
  autoFilter?: boolean;
}

const MIN_COL_WIDTH = 10;
const MAX_COL_WIDTH = 60;
const SAFE_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/** Converts a 0-based column index to an Excel A1 column reference (`0 -> "A"`, `26 -> "AA"`). */
export function excelColumnName(colIndex: number): string {
  let n = Math.floor(colIndex);
  if (n < 0) {
    n = 0;
  }
  let name = "";
  while (n >= 0) {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
  }
  return name;
}

/** Sanitizes a worksheet tab title per Excel's rules (max 31 chars, no `: \ / ? * [ ]`). */
export function sanitizeSheetName(raw: string | undefined): string {
  const cleaned = (raw ?? "Results")
    .replace(/[:\\/?*[\]]/g, " ")
    .replace(/[\x00-\x1F]/g, "")
    .trim();
  return (cleaned || "Results").slice(0, 31);
}

/** Strips control bytes forbidden by XML 1.0 and escapes XML entities. */
export function escapeXmlText(value: string): string {
  return value
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Computes auto-sized Excel column widths (in character units) from header labels and row cells.
 * Header cells get extra room (+4) so bold text does not clip behind the AutoFilter dropdown button.
 */
export function computeExcelColumnWidths(
  headers: string[],
  rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>
): number[] {
  return headers.map((header, colIdx) => {
    let maxLen = String(header ?? "").length + 4;
    for (const row of rows) {
      const val = row?.[colIdx];
      if (val === null || val === undefined) {
        continue;
      }
      const lines = String(val).split(/\r?\n/);
      for (const line of lines) {
        const candidate = line.length + 2;
        if (candidate > maxLen) {
          maxLen = candidate;
        }
      }
    }
    return Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, maxLen));
  });
}

function isExcelSafeNumber(raw: string): boolean {
  if (!SAFE_NUMBER_RE.test(raw)) {
    return false;
  }
  const num = Number(raw);
  return Number.isFinite(num) && Math.abs(num) <= Number.MAX_SAFE_INTEGER;
}

function renderInlineStringCell(ref: string, text: string, styleIdx = 0): string {
  const sAttr = styleIdx > 0 ? ` s="${styleIdx}"` : "";
  return `<c r="${ref}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${escapeXmlText(text)}</t></is></c>`;
}

function buildWorksheetXml(
  headers: string[],
  rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>,
  options: Required<Pick<XlsxWorkbookOptions, "freezeHeader" | "autoFilter">>
): string {
  const colCount = headers.length;
  const totalRows = 1 + rows.length;
  const lastCol = colCount > 0 ? excelColumnName(colCount - 1) : "A";
  const rangeRef = `A1:${lastCol}${Math.max(1, totalRows)}`;

  const sheetViewsXml =
    options.freezeHeader && colCount > 0
      ? `<sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
      : `<sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews>`;

  const widths = computeExcelColumnWidths(headers, rows);
  const colsXml =
    widths.length > 0
      ? `<cols>${widths
          .map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`)
          .join("")}</cols>`
      : "";

  const xmlRows: string[] = [];
  if (colCount > 0) {
    const headerCells = headers
      .map((h, c) => renderInlineStringCell(`${excelColumnName(c)}1`, String(h ?? ""), 1))
      .join("");
    xmlRows.push(`<row r="1">${headerCells}</row>`);

    rows.forEach((row, rIdx) => {
      const excelRowNum = rIdx + 2;
      const cells: string[] = [];
      for (let c = 0; c < colCount; c++) {
        const raw = row?.[c];
        if (raw === null || raw === undefined) {
          continue;
        }
        const ref = `${excelColumnName(c)}${excelRowNum}`;
        if (typeof raw === "number" && Number.isFinite(raw)) {
          cells.push(`<c r="${ref}"><v>${raw}</v></c>`);
          continue;
        }
        const str = String(raw);
        if (isExcelSafeNumber(str)) {
          cells.push(`<c r="${ref}"><v>${str}</v></c>`);
        } else {
          cells.push(renderInlineStringCell(ref, str, 0));
        }
      }
      xmlRows.push(`<row r="${excelRowNum}">${cells.join("")}</row>`);
    });
  }

  const autoFilterXml =
    options.autoFilter && colCount > 0 ? `<autoFilter ref="${rangeRef}"/>` : "";

  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`,
    `<dimension ref="${rangeRef}"/>`,
    sheetViewsXml,
    `<sheetFormatPr defaultRowHeight="15"/>`,
    colsXml,
    `<sheetData>${xmlRows.join("")}</sheetData>`,
    autoFilterXml,
    `</worksheet>`,
  ].join("");
}

function buildStylesXml(): string {
  // Note: Excel reserves fill index 0 ("none") and fill index 1 ("gray125"); custom fills must start at index 2.
  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`,
    `<fonts count="2">`,
    `<font><sz val="11"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="11"/><color rgb="FF1F2328"/><name val="Calibri"/></font>`,
    `</fonts>`,
    `<fills count="3">`,
    `<fill><patternFill patternType="none"/></fill>`,
    `<fill><patternFill patternType="gray125"/></fill>`,
    `<fill><patternFill patternType="solid"><fgColor rgb="FFEAECEF"/><bgColor indexed="64"/></patternFill></fill>`,
    `</fills>`,
    `<borders count="2">`,
    `<border><left/><right/><top/><bottom/><diagonal/></border>`,
    `<border><left/><right/><top/><bottom style="thin"><color rgb="FFD0D7DE"/></bottom><diagonal/></border>`,
    `</borders>`,
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`,
    `<cellXfs count="2">`,
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`,
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>`,
    `</cellXfs>`,
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>`,
    `</styleSheet>`,
  ].join("");
}

function buildWorkbookXml(
  sheetName: string,
  colCount: number,
  totalRows: number,
  autoFilter: boolean
): string {
  const escapedSheet = escapeXmlText(sheetName);
  let definedNamesXml = "";
  if (autoFilter && colCount > 0) {
    const quotedSheet = `'${sheetName.replace(/'/g, "''")}'`;
    const lastCol = excelColumnName(colCount - 1);
    const filterRange = `${quotedSheet}!$A$1:$${lastCol}$${Math.max(1, totalRows)}`;
    definedNamesXml = `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">${escapeXmlText(filterRange)}</definedName></definedNames>`;
  }
  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`,
    `<sheets><sheet name="${escapedSheet}" sheetId="1" r:id="rId1"/></sheets>`,
    definedNamesXml,
    `</workbook>`,
  ].join("");
}

const CONTENT_TYPES_XML = [
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`,
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
  `<Default Extension="xml" ContentType="application/xml"/>`,
  `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`,
  `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
  `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`,
  `</Types>`,
].join("");

const ROOT_RELS_XML = [
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>`,
  `</Relationships>`,
].join("");

const WORKBOOK_RELS_XML = [
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>`,
  `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
  `</Relationships>`,
].join("");

// ── Minimal pure-Node PKZIP writer (Deflate + CRC-32, zero external deps) ───

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipEntries(entries: ReadonlyArray<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.content, "utf8");
    const compressed = zlib.deflateRawSync(rawBuf);
    const checksum = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4);         // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8);          // Compression method: Deflate
    localHeader.writeUInt16LE(0, 10);         // Mod time
    localHeader.writeUInt16LE(0x0021, 12);    // Mod date (1980-01-01)
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4);         // Version made by
    centralHeader.writeUInt16LE(20, 6);         // Version needed
    centralHeader.writeUInt16LE(0x0800, 8);     // UTF-8 filename flag
    centralHeader.writeUInt16LE(8, 10);         // Compression method: Deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * Builds a complete OpenXML `.xlsx` workbook binary Buffer with:
 * - Bold, shaded, bottom-bordered header row (`xl/styles.xml`)
 * - Frozen top header row (`ySplit="1" state="frozen"`)
 * - AutoFilter enabled across all columns (`<autoFilter>` + `_xlnm._FilterDatabase`)
 * - Auto-sized column widths (`<cols>`) computed from header and cell contents
 */
export function buildXlsxWorkbook(
  headers: string[],
  rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>,
  options: XlsxWorkbookOptions = {}
): Buffer {
  const sheetName = sanitizeSheetName(options.sheetName);
  const freezeHeader = options.freezeHeader !== false;
  const autoFilter = options.autoFilter !== false;
  const worksheetXml = buildWorksheetXml(headers, rows, { freezeHeader, autoFilter });
  const workbookXml = buildWorkbookXml(sheetName, headers.length, 1 + rows.length, autoFilter);
  const stylesXml = buildStylesXml();

  return zipEntries([
    { name: "[Content_Types].xml", content: CONTENT_TYPES_XML },
    { name: "_rels/.rels", content: ROOT_RELS_XML },
    { name: "xl/workbook.xml", content: workbookXml },
    { name: "xl/_rels/workbook.xml.rels", content: WORKBOOK_RELS_XML },
    { name: "xl/styles.xml", content: stylesXml },
    { name: "xl/worksheets/sheet1.xml", content: worksheetXml },
  ]);
}
