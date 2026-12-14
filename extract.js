'use strict';

// extract.js - Turn an uploaded document file into plain text so the bot can
// use it as study material (kisi-kisi, notes, slides, spreadsheets) even
// though the AI models only accept text and images, never raw files.
//
// Supported formats: PDF, DOC, DOCX, XLS, XLSX, XLSB, ODS, CSV, TSV, TXT,
// MD, RTF, PPT, PPTX, ODT, ODP. Every parser is pure JavaScript and lazy
// loaded, so the bot only pays the memory cost for formats actually used.

const MAX_TEXT_CHARS = 20000;

// Zip-based formats (PPTX, ODF) are decompressed entry by entry. The
// declared uncompressed size in the central directory is checked BEFORE
// adm-zip inflates anything, so a small zip-bomb upload cannot expand
// into hundreds of MB of RAM on the 512MB host (adm-zip caps inflation
// at the declared size, but the declared size itself was unbounded).
// 3 concurrent extracts x 32MB stays well inside the 256MB heap cap.
const MAX_ZIP_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 32 * 1024 * 1024;

const EXT_TO_FORMAT = {
  '.pdf': 'pdf',
  '.doc': 'doc',
  '.docx': 'docx',
  '.xls': 'xls',
  '.xlsx': 'xlsx',
  '.xlsb': 'xlsb',
  '.ods': 'ods',
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.txt': 'txt',
  '.md': 'md',
  '.markdown': 'md',
  '.rtf': 'rtf',
  '.ppt': 'ppt',
  '.pps': 'ppt',
  '.pptx': 'pptx',
  '.odt': 'odt',
  '.odp': 'odp',
};

const MIME_TO_FORMAT = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/rtf': 'rtf',
  'text/rtf': 'rtf',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'text/plain': 'txt',
};

const SPREADSHEET_FORMATS = new Set(['xls', 'xlsx', 'xlsb', 'ods', 'csv', 'tsv']);

function detectFormat(fileName, mimeType) {
  if (fileName && typeof fileName === 'string') {
    const dot = fileName.lastIndexOf('.');
    if (dot !== -1) {
      const format = EXT_TO_FORMAT[fileName.slice(dot).toLowerCase()];
      if (format) return format;
    }
  }
  if (mimeType && typeof mimeType === 'string') {
    const format = MIME_TO_FORMAT[mimeType.split(';')[0].trim().toLowerCase()];
    if (format) return format;
  }
  return null;
}

// Sniff a PDF even when Telegram reports a generic name or mime type.
function sniffFormat(buffer) {
  if (buffer && buffer.length >= 5 && buffer.toString('latin1', 0, 5) === '%PDF-') {
    return 'pdf';
  }
  return null;
}

function normalizeText(text) {
  if (!text || typeof text !== 'string') return '';
  let out = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u000B\f]/g, '\n')
    .replace(/\u00A0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ +\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // Drop junk lines that are a single punctuation mark (slide master
  // placeholders, stray bullets) without touching real content lines.
  out = out
    .split('\n')
    .filter((line) => !/^[^\p{L}\p{N}\s]$/u.test(line.trim()))
    .join('\n');
  if (out.length > MAX_TEXT_CHARS) {
    out = out.slice(0, MAX_TEXT_CHARS);
  }
  return out;
}

function unescapeXml(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

let pdfjsModulePromise = null;
function loadPdfjs() {
  if (!pdfjsModulePromise) {
    pdfjsModulePromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return pdfjsModulePromise;
}

async function extractPdf(buffer) {
  const pdfjs = await loadPdfjs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    isEvalSupported: false,
  });
  const doc = await loadingTask.promise;
  try {
    const maxPages = Math.min(doc.numPages, 50);
    const lines = [];
    for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      try {
        const textContent = await page.getTextContent();
        let currentLine = '';
        let lastY = null;
        for (const item of textContent.items) {
          if (!item || typeof item.str !== 'string') continue;
          const y = Array.isArray(item.transform) ? item.transform[5] : null;
          if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && currentLine) {
            lines.push(currentLine);
            currentLine = '';
          }
          currentLine += item.str;
          if (item.hasEOL) {
            lines.push(currentLine);
            currentLine = '';
            lastY = null;
          } else {
            currentLine += ' ';
            lastY = y;
          }
        }
        if (currentLine) lines.push(currentLine);
        lines.push('');
      } finally {
        // Release this page's parsed structures (operator list, resources)
        // right away instead of letting every page pile up until the whole
        // document is destroyed at the end.
        if (page && typeof page.cleanup === 'function') {
          try {
            page.cleanup();
          } catch (_) {}
        }
      }
    }
    return lines.join('\n');
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

async function extractDocx(buffer) {
  const mammoth = require('mammoth');
  const result = await mammoth.extractRawText({ buffer });
  return result && result.value ? result.value : '';
}

async function extractDoc(buffer) {
  const WordExtractor = require('word-extractor');
  const extractor = new WordExtractor();
  const doc = await extractor.extract(buffer);
  return doc && typeof doc.getBody === 'function' ? doc.getBody() : '';
}

function extractSpreadsheet(buffer) {
  const XLSX = require('xlsx');
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const parts = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;
    const csv = XLSX.utils.sheet_to_csv(sheet, { skipHidden: true });
    if (csv && csv.trim()) {
      parts.push(`=== Sheet: ${sheetName} ===\n${csv.trim()}`);
    }
  }
  return parts.join('\n\n');
}

// Read one zip entry as UTF-8 text, refusing entries whose declared
// uncompressed size exceeds the per-entry cap or pushes the running
// total for this document past the total cap. The size check happens
// before getData(), i.e. before any decompression allocates memory.
function readZipEntryText(entry, budget) {
  const declared = entry && entry.header ? entry.header.size : NaN;
  if (!Number.isFinite(declared) || declared < 0 || declared > MAX_ZIP_ENTRY_BYTES) {
    const err = new Error(
      `Zip entry too large: ${entry ? entry.entryName : '?'} declares ${declared} bytes`
    );
    err.code = 'EXTRACT_ENTRY_TOO_LARGE';
    throw err;
  }
  budget.total += declared;
  if (budget.total > MAX_ZIP_TOTAL_BYTES) {
    const err = new Error('Zip entries too large: total decompression budget exceeded');
    err.code = 'EXTRACT_ENTRY_TOO_LARGE';
    throw err;
  }
  return entry.getData().toString('utf8');
}

function extractPptx(buffer) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip(buffer);
  const slideEntries = zip
    .getEntries()
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.entryName))
    .sort((a, b) => {
      const na = parseInt(a.entryName.match(/slide(\d+)\.xml$/)[1], 10);
      const nb = parseInt(b.entryName.match(/slide(\d+)\.xml$/)[1], 10);
      return na - nb;
    });
  const slides = [];
  const budget = { total: 0 };
  for (const entry of slideEntries) {
    const xml = readZipEntryText(entry, budget);
    const paragraphs = [];
    for (const paraXml of xml.split(/<a:p[ >]/).slice(1)) {
      const runs = [];
      const runRe = /<a:t>([\s\S]*?)<\/a:t>/g;
      let m;
      while ((m = runRe.exec(paraXml)) !== null) {
        runs.push(unescapeXml(m[1]));
      }
      const line = runs.join('').trim();
      if (line) paragraphs.push(line);
    }
    if (paragraphs.length > 0) {
      slides.push(paragraphs.join('\n'));
    }
  }
  return slides.join('\n\n');
}

function extractOdf(buffer) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip(buffer);
  const entry = zip.getEntry('content.xml');
  if (!entry) return '';
  let xml = readZipEntryText(entry, { total: 0 });
  xml = xml
    .replace(/<text:s(?:\s[^>]*)?\/>/g, ' ')
    .replace(/<text:tab(?:\s[^>]*)?\/>/g, '\t')
    .replace(/<text:line-break(?:\s[^>]*)?\/>/g, '\n')
    .replace(/<text:p(?:\s[^>]*)?>/g, '\n')
    .replace(/<text:h(?:\s[^>]*)?>/g, '\n')
    .replace(/<table:table-row(?:\s[^>]*)?>/g, '\n')
    .replace(/<\/table:table-cell>/g, ' | ')
    .replace(/<[^>]+>/g, '');
  return unescapeXml(xml);
}

// Legacy binary PowerPoint (.ppt): the text lives in TextCharsAtom (4000,
// UTF-16LE) and TextBytesAtom (4008, Latin-1) records inside the
// "PowerPoint Document" stream of the OLE compound file.
function extractPpt(buffer) {
  const XLSX = require('xlsx');
  const cfb = XLSX.CFB.read(buffer, { type: 'buffer' });
  const entries = cfb.FileIndex || [];
  const docEntry = entries.find((e) => /(^|\/)PowerPoint Document$/.test(e.name || ''));
  if (!docEntry || !docEntry.content) return '';
  const stream = Buffer.isBuffer(docEntry.content)
    ? docEntry.content
    : Buffer.from(docEntry.content);
  const texts = [];

  function walk(start, end) {
    let offset = start;
    while (offset + 8 <= end) {
      const verInstance = stream.readUInt16LE(offset);
      const recType = stream.readUInt16LE(offset + 2);
      const recLen = stream.readUInt32LE(offset + 4);
      const bodyStart = offset + 8;
      const bodyEnd = Math.min(bodyStart + recLen, end);
      if (bodyEnd <= bodyStart && recType !== 4000 && recType !== 4008) break;
      if (recType === 4000) {
        texts.push(stream.toString('utf16le', bodyStart, bodyEnd));
      } else if (recType === 4008) {
        texts.push(stream.toString('latin1', bodyStart, bodyEnd));
      } else if ((verInstance & 0x000f) === 0x000f) {
        walk(bodyStart, bodyEnd);
      }
      if (bodyEnd <= offset) break;
      offset = bodyEnd;
    }
  }

  walk(0, stream.length);
  return texts
    .map((chunk) => chunk.replace(/[\u0000-\u0008\u000E-\u001F]/g, '').trim())
    .filter(Boolean)
    .join('\n');
}

// RTF-to-text with a small group-aware parser: destination groups that hold
// no document text (font tables, colour tables, pictures, metadata, ...)
// are skipped whole, \'xx hex escapes and \uN unicode escapes are decoded,
// and \par becomes a newline.
const RTF_SKIP_DESTINATIONS = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'objdata',
  'datastore', 'themedata', 'colorschememapping', 'latentstyles', 'rsidtbl',
  'generator', 'xmlnstbl', 'filetbl', 'revtbl', 'listtable',
  'listoverridetable', 'docvar', 'fldinst', 'header', 'footer', 'footnote',
  'annotation', 'shp', 'shpinst', 'nonesttables', 'mmathpr',
]);

function stripRtf(rtf) {
  const s = String(rtf || '');
  const n = s.length;
  let out = '';
  let i = 0;

  // Skip a balanced {...} group starting at s[pos] === '{'.
  function skipGroup(pos) {
    let depth = 0;
    while (pos < n) {
      const c = s[pos];
      if (c === '\\') {
        pos += 2;
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) return pos + 1;
      }
      pos++;
    }
    return pos;
  }

  // Peek at the first token of the group starting at s[pos] === '{'.
  function groupDestination(pos) {
    let j = pos + 1;
    while (j < n && (s[j] === ' ' || s[j] === '\n' || s[j] === '\r')) j++;
    if (s[j] !== '\\') return null;
    if (s[j + 1] === '*') return '*';
    const m = /^\\([a-zA-Z]+)/.exec(s.slice(j, j + 24));
    return m ? m[1].toLowerCase() : null;
  }

  while (i < n) {
    const c = s[i];
    if (c === '{') {
      const dest = groupDestination(i);
      if (dest === '*' || (dest && RTF_SKIP_DESTINATIONS.has(dest))) {
        i = skipGroup(i);
      } else {
        i++;
      }
      continue;
    }
    if (c === '}') {
      i++;
      continue;
    }
    if (c === '\\') {
      const next = s[i + 1];
      if (next === "'") {
        const hex = s.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
          continue;
        }
        i += 2;
        continue;
      }
      const wordMatch = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(s.slice(i, i + 26));
      if (wordMatch) {
        const word = wordMatch[1].toLowerCase();
        if (word === 'par' || word === 'line') out += '\n';
        else if (word === 'tab') out += '\t';
        else if (word === 'u' && wordMatch[2] !== undefined) {
          let code = parseInt(wordMatch[2], 10);
          if (code < 0) code += 65536;
          out += String.fromCharCode(code);
          i += wordMatch[0].length;
          // Skip the single-byte fallback character after \uN.
          if (s[i] === '\\' && s[i + 1] === "'") i += 4;
          else if (i < n && s[i] !== '\\' && s[i] !== '{' && s[i] !== '}') i++;
          continue;
        }
        i += wordMatch[0].length;
        continue;
      }
      if (next === '{' || next === '}' || next === '\\') {
        out += next;
        i += 2;
        continue;
      }
      if (next === '~') {
        out += ' ';
        i += 2;
        continue;
      }
      i += 2;
      continue;
    }
    if (c !== '\n' && c !== '\r') out += c;
    i++;
  }
  return out;
}

// Extraction is CPU- and memory-hungry (a single PDF parse spins up the
// pdf.js worker and its font caches), so at most 3 files are parsed at the
// same time. Further uploads wait in a queue instead of piling onto the RAM
// all at once; the per-user upload quota still applies before this.
//
// The queue itself is capped: every waiter holds its file buffer (up to
// 10MB) in memory, so an unbounded queue would let a burst grow RAM without
// limit. Past MAX_QUEUE_WAITERS the upload is refused with an
// EXTRACT_QUEUE_FULL error and the caller tells the user to retry shortly.
//
// Priority users (the Prioritas label) are served first: their uploads are
// inserted ahead of regular waiters, FIFO within each class.
const MAX_CONCURRENT_EXTRACTS = 3;
const MAX_QUEUE_WAITERS = 20;
let activeExtracts = 0;
const extractWaiters = [];

function acquireExtractSlot(priority) {
  if (activeExtracts < MAX_CONCURRENT_EXTRACTS) {
    activeExtracts++;
    return Promise.resolve();
  }
  if (extractWaiters.length >= MAX_QUEUE_WAITERS) {
    const err = new Error('Extraction queue is full');
    err.code = 'EXTRACT_QUEUE_FULL';
    throw err;
  }
  return new Promise((resolve) => {
    const waiter = { resolve, priority: priority === true };
    if (waiter.priority) {
      const firstRegular = extractWaiters.findIndex((w) => !w.priority);
      if (firstRegular === -1) {
        extractWaiters.push(waiter);
      } else {
        extractWaiters.splice(firstRegular, 0, waiter);
      }
    } else {
      extractWaiters.push(waiter);
    }
  });
}

function releaseExtractSlot() {
  const next = extractWaiters.shift();
  if (next) {
    // Hand the slot straight to the first waiter in line (Priority users
    // are queued ahead of regular ones); the count stays the same.
    next.resolve();
  } else {
    activeExtracts--;
  }
}

function getExtractStats() {
  return {
    active: activeExtracts,
    waiting: extractWaiters.length,
    waitingPriority: extractWaiters.filter((w) => w.priority).length,
  };
}

async function extractText(buffer, format, opts = {}) {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Empty file buffer');
  }
  await acquireExtractSlot(Boolean(opts && opts.priority));
  try {
    return await parseToText(buffer, format);
  } finally {
    releaseExtractSlot();
  }
}

async function parseToText(buffer, format) {
  let raw = '';
  switch (format) {
    case 'pdf':
      raw = await extractPdf(buffer);
      break;
    case 'docx':
      raw = await extractDocx(buffer);
      break;
    case 'doc':
      raw = await extractDoc(buffer);
      break;
    case 'pptx':
      raw = extractPptx(buffer);
      break;
    case 'ppt':
      raw = extractPpt(buffer);
      break;
    case 'odt':
    case 'odp':
      raw = extractOdf(buffer);
      break;
    case 'txt':
    case 'md':
      raw = buffer.toString('utf8');
      break;
    case 'rtf':
      raw = stripRtf(buffer.toString('latin1'));
      break;
    default:
      if (SPREADSHEET_FORMATS.has(format)) {
        try {
          raw = extractSpreadsheet(buffer);
        } catch (err) {
          if (format === 'csv' || format === 'tsv') {
            raw = buffer.toString('utf8');
          } else {
            throw err;
          }
        }
        break;
      }
      throw new Error(`Unsupported format: ${format}`);
  }
  return normalizeText(raw);
}

module.exports = {
  MAX_TEXT_CHARS,
  MAX_ZIP_ENTRY_BYTES,
  MAX_ZIP_TOTAL_BYTES,
  MAX_CONCURRENT_EXTRACTS,
  MAX_QUEUE_WAITERS,
  getExtractStats,
  SUPPORTED_FORMATS: Object.keys(EXT_TO_FORMAT).map((ext) => ext.slice(1)),
  detectFormat,
  sniffFormat,
  normalizeText,
  stripRtf,
  extractText,
};
