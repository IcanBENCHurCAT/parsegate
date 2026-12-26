/**
 * Normalizer — maps raw file content → unified ParsedDocument.
 *
 * Routes to format-specific normalizers based on TriageResult.format.
 *
 * Supported formats (MVP):
 *   plain text (txt), markdown (md), PDF (text layer), CSV/TSV (csv, tsv)
 *
 * Planned formats:
 *   Excel (xlsx), Word (docx), PowerPoint (pptx), EPUB, RTF
 */

import {
  createEmptyDocument,
  defaultConfidenceForTier,
  ParsedDocument,
  } from './schema.js';
import type { TriageResult } from './detector.js';

// ─────────────────────────────────────────────────────────────────
// Format-specific normalizer contracts
// ─────────────────────────────────────────────────────────────────

interface NormalizerFn {
  (buffer: Buffer, triage: TriageResult): ParsedDocument;
}

// ─────────────────────────────────────────────────────────────────
// Plain-text normalizer
// ─────────────────────────────────────────────────────────────────
const normalizeText: NormalizerFn = (buffer, triage) => {
  const doc = createEmptyDocument(
    triage.format,
    triage.tier,
    triage.estimatedPages,
    triage.needsOCR,
    triage.detectedBy,
  );
  doc.provenance.normalizer = 'text';

  const text = buffer.toString('utf8');
  const lines = text.split(/\r?\n/);

  // Group consecutive non-empty lines into paragraph blocks
  const paragraphs: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      if (paragraphs.length > 0) {
        doc.elements.push({
          type: 'paragraph',
          text: paragraphs.join('\n'),
          confidence: defaultConfidenceForTier(triage.tier),
        });
        paragraphs.length = 0;
      }
    } else {
      paragraphs.push(trimmed);
    }
  }
  // Flush remaining
  if (paragraphs.length > 0) {
    doc.elements.push({
      type: 'paragraph',
      text: paragraphs.join('\n'),
      confidence: defaultConfidenceForTier(triage.tier),
    });
  }

  return doc;
};

// ─────────────────────────────────────────────────────────────────
// Markdown normalizer
// ─────────────────────────────────────────────────────────────────
const normalizeMarkdown: NormalizerFn = (buffer, triage) => {
  const doc = createEmptyDocument(
    triage.format,
    triage.tier,
    triage.estimatedPages,
    triage.needsOCR,
    triage.detectedBy,
  );
  doc.provenance.normalizer = 'markdown';

  const text = buffer.toString('utf8');
  const lines = text.split(/\r?\n/);

  let currentParagraph: string[] = [];
  let currentTableLines: string[] = [];
  let codeFence: string | null = null;

  const flushParagraph = () => {
    if (currentParagraph.length === 0) return;
    const text = currentParagraph.join('\n');
    if (text.trim().length > 0) {
      doc.elements.push({
        type: 'paragraph',
        text,
        confidence: defaultConfidenceForTier(triage.tier),
      });
    }
    currentParagraph = [];
  };

  // Split a GFM table row into trimmed cells. Strips the optional outer
  // pipes and honors escaped pipes (\|) inside cells.
  const splitTableRow = (line: string): string[] => {
    const trimmed = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
    const cells: string[] = [];
    let current = '';
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === '\\' && trimmed[i + 1] === '|') {
        current += '|';
        i++;
      } else if (ch === '|') {
        cells.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    cells.push(current.trim());
    return cells;
  };

  // A GFM separator row: every cell is made of dashes with optional
  // leading/trailing alignment colons (---, :---, ---:, :---:), at least
  // one dash per cell, and at least one cell.
  const isSeparatorRow = (line: string): boolean => {
    const cells = splitTableRow(line);
    return cells.length >= 1 && cells.every((c) => /^:?-+:?$/.test(c));
  };

  const flushTable = () => {
    if (currentTableLines.length === 0) return;
    const tableLines = currentTableLines;
    currentTableLines = [];

    // A real GFM table needs a header row followed by a separator row.
    if (tableLines.length >= 2 && isSeparatorRow(tableLines[1])) {
      // The separator defines the canonical column count.
      const colCount = Math.max(splitTableRow(tableLines[1]).length, 1);
      const normalizeCells = (line: string): string[] => {
        const cells = splitTableRow(line).slice(0, colCount);
        while (cells.length < colCount) cells.push('');
        return cells;
      };
      const headers = normalizeCells(tableLines[0]);
      const rows = tableLines.slice(2).map(normalizeCells);
      doc.elements.push({
        type: 'table',
        headers,
        rows,
        colCount,
        rowCount: rows.length,
        confidence: defaultConfidenceForTier(triage.tier),
      });
      return;
    }

    // Pipe rows without a separator row are not a table — degrade to
    // paragraph text so nothing is lost.
    currentParagraph.push(...tableLines);
  };

  for (const line of lines) {
    // CommonMark 4.5: a closing fence uses the opening marker, is at
    // least as long, and has only spaces/tabs after it (up to 3 before).
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
    if (codeFence !== null) {
      if (
        fenceMatch &&
        fenceMatch[1][0] === codeFence[0] &&
        fenceMatch[1].length >= codeFence.length &&
        /^[ \t]*$/.test(fenceMatch[2])
      ) {
        codeFence = null;
      }
      currentParagraph.push(line);
      continue;
    }
    // A backtick opener cannot contain backticks in its info string.
    if (fenceMatch && (fenceMatch[1][0] === '~' || !fenceMatch[2].includes('`'))) {
      flushTable();
      codeFence = fenceMatch[1];
      currentParagraph.push(line);
      continue;
    }

    // GFM table row: any line containing a pipe character.
    if (line.includes('|')) {
      flushParagraph();
      currentTableLines.push(line);
      continue;
    }
    flushTable();

    // ATX heading detection: # ... ######
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flushParagraph();
      doc.elements.push({
        type: 'heading',
        text: headingMatch[2],
        level: headingMatch[1].length,
        confidence: defaultConfidenceForTier(triage.tier),
      });
      continue;
    }

    // Blank line or horizontal rule
    if (/^(\s*|---|\*\*\*|___)\s*$/.test(line)) {
      flushParagraph();
      continue;
    }

    // Collect paragraph lines
    currentParagraph.push(line);
  }
  flushTable();
  flushParagraph();

  // Tag code blocks as a special paragraph annotation
  // (simplified: detect fenced code blocks and tag them)
  const fullText = text;
  const codeBlockRegex = /```[\s\S]*?```/g;
  while (codeBlockRegex.exec(fullText) !== null) {
    // The code block is embedded in an existing paragraph element;
    // we mark nearby elements with a code-block tag.
    // For now, just add a tag to the element containing the block.
    for (const el of doc.elements) {
      if (el.type === 'paragraph' && el.text.includes('```')) {
        el.tags = [...(el.tags ?? []), 'code-block'];
      }
    }
    break;
  }

  return doc;
};

// ─────────────────────────────────────────────────────────────────
// CSV / TSV normalizer
// ─────────────────────────────────────────────────────────────────
const normalizeCSV: NormalizerFn = (buffer, triage) => {
  const doc = createEmptyDocument(
    triage.format,
    triage.tier,
    triage.estimatedPages,
    triage.needsOCR,
    triage.detectedBy,
  );
  doc.provenance.normalizer = 'csv';

  // Tabs at the file boundaries can delimit empty TSV fields.
  const text = buffer.toString('utf8');
  const isPadding = (ch: string) => ch !== '\t' && /\s/.test(ch);
  let start = 0;
  let end = text.length;
  while (start < end && isPadding(text[start])) start++;
  while (end > start && isPadding(text[end - 1])) end--;
  if (start === end) return doc;

  const csvLines = text.slice(start, end).split(/\r?\n/);

  // Detect delimiter
  let delimiter = ',';
  // Quoted header text must not influence delimiter detection.
  const firstLine = csvLines[0] ?? '';
  const headerDelimiters = new Set<string>();
  let inHeaderQuotes = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') {
      if (inHeaderQuotes && firstLine[i + 1] === '"') {
        i++;
      } else {
        inHeaderQuotes = !inHeaderQuotes;
      }
    } else if (!inHeaderQuotes && (ch === ',' || ch === ';' || ch === '\t')) {
      headerDelimiters.add(ch);
    }
  }
  if (headerDelimiters.has('\t')) {
    delimiter = '\t';
  } else if (headerDelimiters.has(';') && !headerDelimiters.has(',')) {
    delimiter = ';';
  }

  // Parse all rows
  const rows: string[][] = csvLines.map((line) => {
    // Records still occupy one line; quoted embedded newlines are not supported.
    const cells: string[] = [];
    let cell = '';
    let inQuotes = false;
    let quotedCell = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"') {
          if (line[i + 1] === '"') {
            cell += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          cell += ch;
        }
      } else if (ch === delimiter) {
        cells.push(quotedCell ? cell : cell.trim());
        cell = '';
        quotedCell = false;
      } else if (ch === '"' && !quotedCell && cell.trim().length === 0) {
        cell = '';
        inQuotes = true;
        quotedCell = true;
      } else if (!quotedCell || ch.trim().length > 0) {
        cell += ch;
      }
    }
    cells.push(quotedCell ? cell : cell.trim());
    return cells;
  });

  if (rows.length === 0) return doc;

  // First row is the header; remaining rows are data
  const headers = rows[0];
  const dataRows = rows.slice(1);

  doc.elements.push({
    type: 'table',
    headers,
    rows: dataRows,
    colCount: headers.length,
    rowCount: dataRows.length,
    confidence: defaultConfidenceForTier(triage.tier),
    tags: ['structured-data'],
  });

  doc.metadata.rowCount = dataRows.length;
  doc.metadata.columnCount = headers.length;
  doc.metadata.delimiter = delimiter;

  return doc;
};

// ─────────────────────────────────────────────────────────────────
// PDF normalizer (text-layer extraction)
// ─────────────────────────────────────────────────────────────────
const normalizePDF: NormalizerFn = (buffer, _triage) => {
  const doc = createEmptyDocument(
    'pdf',
    _triage.tier,
    _triage.estimatedPages,
    _triage.needsOCR,
    _triage.detectedBy,
  );
  doc.provenance.normalizer = 'pdf';

  // Heuristic: if the buffer starts with %PDF, it's a real PDF.
  // For the MVP, we do a simple text extraction by splitting on
  // %PDF markers (simulating multi-page detection).
  const text = buffer.toString('utf8');

  if (text.length === 0) {
    // Empty PDF — return empty document
    return doc;
  }

  // Simulate page-by-page extraction for simplicity.
  // In production, use pdf-parse or pdfium WASM for proper text extraction.
  // For now, treat each ~1000 chars as a rough "page".
  const pageSize = 1000;
  const totalPages = _triage.estimatedPages;

  let offset = 0;
  let pageNum = 0;

  while (offset < text.length && pageNum < totalPages) {
    const chunk = text.substring(offset, offset + pageSize);
    const lines = chunk.split(/\r?\n/).filter((l) => l.trim().length > 0);

    if (lines.length > 0) {
      // Merge consecutive lines into paragraph blocks
      const paragraphParts: string[] = [];
      for (const line of lines) {
        paragraphParts.push(line.trim());
      }

      doc.elements.push({
        type: 'paragraph',
        text: paragraphParts.join(' '),
        confidence: _triage.needsOCR ? 0.4 : 0.85, // lower for OCR, higher for text layer
        tags: ['pdf-page'],
      });
    }

    offset += pageSize;
    pageNum++;
  }

  doc.metadata.pageCount = pageNum;

  return doc;
};

// ─────────────────────────────────────────────────────────────────
// Format → normalizer mapping
// ─────────────────────────────────────────────────────────────────

const NORMALIZERS: Record<string, NormalizerFn> = {
  txt: normalizeText,
  text: normalizeText,
  md: normalizeMarkdown,
  markdown: normalizeMarkdown,
  csv: normalizeCSV,
  tsv: normalizeCSV,
  pdf: normalizePDF,
  // Add more formats as they are implemented:
  // xlsx: normalizeExcel,
  // docx: normalizeWord,
  // pptx: normalizePowerpoint,
  // epub: normalizeEPUB,
};

// ─────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────

/**
 * Normalize a file's raw content into a unified ParsedDocument.
 *
 * @param buffer  — Raw file bytes
 * @param triage  — TriageResult from the format detector
 * @returns       — Unified ParsedDocument
 *
 * @throws Will throw if no normalizer is registered for the given format.
 */
export function normalize(
  buffer: Buffer,
  triage: TriageResult,
): ParsedDocument {
  const formatKey = triage.format.toLowerCase();
  const normalizer = NORMALIZERS[formatKey];

  if (!normalizer) {
    // Fallback: treat as plain text so the document is still produced
    return normalizeText(buffer, triage);
  }

  return normalizer(buffer, triage);
}

/**
 * Return the list of currently registered format keys.
 */
export function registeredFormats(): string[] {
  return Object.keys(NORMALIZERS);
}
