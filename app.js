/* SpecGuard AI v2.3 — Full Offline E&I Auditor (Electrical + Instrumentation + PDF + Word + Excel + DXF) */
'use strict';

if (typeof pdfjsLib !== 'undefined') {
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

// ================= 1. IEC 60364-5-52 ELECTRICAL & 4-20mA INSTRUMENTATION MATH =================
const IEC_CU_XLPE = {
  1.5: [22.0, 15.43, 0.115], 2.5: [30.0, 9.45, 0.110], 4.0: [40.0, 5.88, 0.104],
  6.0: [52.0, 3.93, 0.100], 10.0: [73.0, 2.33, 0.094], 16.0: [98.0, 1.47, 0.090],
  25.0: [129.0, 0.927, 0.086], 35.0: [160.0, 0.668, 0.083], 50.0: [195.0, 0.494, 0.082],
  70.0: [247.0, 0.342, 0.080], 95.0: [302.0, 0.247, 0.079], 120.0: [351.0, 0.196, 0.078],
  150.0: [404.0, 0.159, 0.077], 185.0: [463.0, 0.128, 0.077], 240.0: [546.0, 0.098, 0.076],
  300.0: [628.0, 0.079, 0.076], 400.0: [735.0, 0.063, 0.075]
};
const IEC_SIZES = Object.keys(IEC_CU_XLPE).map(Number).sort((a, b) => a - b);
const IEC_BREAKERS = [6, 10, 16, 20, 25, 32, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800];
// Instrument cable DC loop resistance (Ohm/km per conductor at 20°C; loop = 2 * R * L_km)
const INST_CU_R_KM = { 0.5: 36.0, 0.75: 24.5, 1.0: 18.1, 1.5: 12.1, 2.5: 7.41 };

const TEMP_DERATING = [[25, 1.04], [30, 1.00], [35, 0.96], [40, 0.91], [45, 0.87], [50, 0.82], [55, 0.76], [60, 0.71]];
const GROUP_DERATING = [[1, 1.00], [2, 0.88], [3, 0.82], [4, 0.77], [6, 0.73], [9, 0.72]];

function getTempFactor(t) {
  if (t <= 25) return 1.04;
  if (t >= 60) return 0.71;
  for (let i = 0; i < TEMP_DERATING.length - 1; i++) {
    const [t1, f1] = TEMP_DERATING[i], [t2, f2] = TEMP_DERATING[i + 1];
    if (t >= t1 && t <= t2) return +(f1 + (f2 - f1) * (t - t1) / (t2 - t1)).toFixed(3);
  }
  return 1.0;
}

function getGroupFactor(n) {
  for (const [k, f] of GROUP_DERATING) { if (n <= k) return f; }
  return 0.70;
}

function nextStandardBreaker(minAmp) {
  return IEC_BREAKERS.find(b => b >= minAmp) || Math.ceil(minAmp / 100) * 100;
}

function parseCableSpec(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toUpperCase().replace(/×/g, 'X').replace(/MM²/g, 'MM2');
  const isArmored = /(SWA|AWA|ARM|GSW|BWA)/.test(s);
  const hasIS = /(IS\/OS|ISOS|I\/OS|INDIVIDUAL|IND\.?\s*SCR|CAM)/.test(s);
  const hasOS = /(OS|OVERALL|SCR|SHIELD|SHLD)/.test(s);
  const m = s.match(/(\d+)\s*([CPT])?\s*X\s*(\d+(?:\.\d+)?)/);
  if (m) {
    const cores = parseInt(m[1], 10);
    const unit = m[2] || 'C';
    const isPair = (unit === 'P' || unit === 'T');
    const size = parseFloat(m[3]);
    return { raw: String(raw).trim(), cores, size, isPair, isArmored, hasIS, hasOS, canonical: `${cores}${unit}x${size}mm2` };
  }
  const single = s.match(/(\d+(?:\.\d+)?)\s*MM2/);
  if (single) {
    const size = parseFloat(single[1]);
    return { raw: String(raw).trim(), cores: 1, size, isPair: false, isArmored, hasIS, hasOS, canonical: `1Cx${size}mm2` };
  }
  return null;
}

function calcVoltageDrop({ tag, size, length, voltage = 400, loadKw = null, currentA = null, ambient = 50, grouped = 3, vdLimit = 5.0, pf = 0.85 }) {
  const nearest = IEC_SIZES.reduce((prev, curr) => Math.abs(curr - size) < Math.abs(prev - size) ? curr : prev);
  if (Math.abs(nearest - size) > 0.2) return null;
  const phases = voltage <= 250 ? 1 : 3;
  let I = currentA;
  if (!I || I <= 0) {
    if (!loadKw || loadKw <= 0) return null;
    I = (loadKw * 1000) / (phases === 3 ? Math.sqrt(3) * voltage * pf : voltage * pf);
  }
  const kt = getTempFactor(ambient), kg = getGroupFactor(grouped);
  const sinPhi = Math.sqrt(Math.max(0, 1 - pf * pf));
  const mult = phases === 3 ? Math.sqrt(3) : 2.0;

  const evalSize = (sz) => {
    const [baseAmp, rKm, xKm] = IEC_CU_XLPE[sz];
    const derated = baseAmp * kt * kg;
    const vdV = mult * I * (length / 1000) * (rKm * pf + xKm * sinPhi);
    return { baseAmp, derated, vdV, vdPct: (vdV / voltage) * 100 };
  };

  const r = evalSize(nearest);
  const ampPass = I <= r.derated, vdPass = r.vdPct <= vdLimit;
  let rec = null;
  if (!ampPass || !vdPass) {
    for (const c of IEC_SIZES) {
      const cr = evalSize(c);
      if (I <= cr.derated && cr.vdPct <= vdLimit) { rec = c; break; }
    }
  }
  const recBreaker = nextStandardBreaker(I * 1.25);
  return {
    tag, size: nearest, voltage, loadKw: loadKw || +((phases === 3 ? Math.sqrt(3) : 1) * voltage * I * pf / 1000).toFixed(2),
    currentA: +I.toFixed(2), length, deratedAmp: +r.derated.toFixed(1),
    vdV: +r.vdV.toFixed(2), vdPct: +r.vdPct.toFixed(2), ampPass, vdPass, rec, recBreaker
  };
}

function calc420Loop({ tag = 'LOOP', sizeMm2 = 1.5, lengthM = 200, supplyV = 24, rLoad = 250, rBarrier = 300, minTxV = 12, isExi = true }) {
  const sizes = Object.keys(INST_CU_R_KM).map(Number);
  const nearest = sizes.reduce((p, c) => Math.abs(c - sizeMm2) < Math.abs(p - sizeMm2) ? c : p);
  const rKm = INST_CU_R_KM[nearest] || 12.1;
  // Loop length = 2 * one-way cable length (go + return)
  const rCable = +(2 * (lengthM / 1000) * rKm).toFixed(2);
  const barrier = isExi ? rBarrier : 0;
  const rTotal = +(rCable + rLoad + barrier).toFixed(2);
  // Worst-case current = 22 mA (NAMUR NE43 high alarm) & nominal max 20 mA
  const vDrop20 = +(0.020 * rTotal).toFixed(2);
  const vTxAvail = +(supplyV - vDrop20).toFixed(2);
  const maxAllowedR = +((supplyV - minTxV) / 0.020).toFixed(1);
  const pass = vTxAvail >= minTxV;
  return { tag, sizeMm2: nearest, lengthM, supplyV, rCable, rLoad, rBarrier: barrier, rTotal, vDrop20, vTxAvail, minTxV, maxAllowedR, pass };
}

// ================= 2. UNIVERSAL OFFLINE PARSERS (XLSX, CSV, DOCX, PDF, DXF) =================
async function unzipEntries(arrayBuffer) {
  const u8 = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid Office ZIP archive');
  const cdOffset = view.getUint32(eocd + 16, true);
  const cdCount = view.getUint16(eocd + 10, true);
  const files = {};
  let ptr = cdOffset;
  const dec = new TextDecoder('utf-8');

  for (let i = 0; i < cdCount; i++) {
    if (view.getUint32(ptr, true) !== 0x02014b50) break;
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commLen = view.getUint16(ptr + 32, true);
    const localOff = view.getUint32(ptr + 42, true);
    const name = dec.decode(u8.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commLen;

    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const rawSlice = u8.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      files[name] = dec.decode(rawSlice);
    } else if (method === 8 && typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(rawSlice);
      writer.close();
      const buf = await new Response(ds.readable).arrayBuffer();
      files[name] = dec.decode(buf);
    }
  }
  return files;
}

async function parseDocxToText(file) {
  const entries = await unzipEntries(await file.arrayBuffer());
  const xml = entries['word/document.xml'];
  if (!xml) throw new Error(`Could not read word/document.xml in ${file.name}`);
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const lines = [];
  doc.querySelectorAll('p').forEach(p => {
    let txt = '';
    p.querySelectorAll('t').forEach(t => txt += t.textContent);
    if (txt.trim()) lines.push(txt.trim());
  });
  return lines.join('\n');
}

async function parsePdfFile(file, maxVisionPages = 4) {
  const buf = await file.arrayBuffer();
  if (typeof pdfjsLib === 'undefined') {
    return { text: '', pageImages: [], isScanned: true, pages: 0 };
  }
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  let fullText = [];
  const pageImages = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const pageText = content.items.map(it => it.str).join(' ').replace(/\s+/g, ' ').trim();
    if (pageText) fullText.push(`[Page ${p}] ${pageText}`);
    if (pageText.length < 80 && pageImages.length < maxVisionPages) {
      const viewport = page.getViewport({ scale: 1.5 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      const b64 = canvas.toDataURL('image/jpeg', 0.82).split(',')[1];
      pageImages.push({ page: p, b64, mime: 'image/jpeg', name: `${file.name} (Page ${p})` });
    }
  }
  const combined = fullText.join('\n');
  return { text: combined, pageImages, isScanned: combined.length < 60, pages: pdf.numPages };
}

async function parseDxfTags(file) {
  const text = await file.text();
  const lines = text.split(/\r?\n/);
  const extracted = [];
  for (let i = 0; i < lines.length - 1; i++) {
    if (lines[i].trim() === '1' && i > 0) {
      const val = lines[i + 1].trim();
      if (val.length >= 2 && val.length <= 60) extracted.push(val);
    }
  }
  return extracted.join('\n');
}

function colRefToIndex(ref) {
  const letters = ref.replace(/[0-9]/g, '');
  let idx = 0;
  for (let i = 0; i < letters.length; i++) idx = idx * 26 + (letters.charCodeAt(i) - 64);
  return idx - 1;
}

async function parseXlsxToRows(file) {
  const entries = await unzipEntries(await file.arrayBuffer());
  const parser = new DOMParser();
  const shared = [];
  if (entries['xl/sharedStrings.xml']) {
    const doc = parser.parseFromString(entries['xl/sharedStrings.xml'], 'application/xml');
    doc.querySelectorAll('si').forEach(si => {
      let txt = '';
      si.querySelectorAll('t').forEach(t => txt += t.textContent);
      shared.push(txt);
    });
  }
  const sheetKey = Object.keys(entries).find(k => /^xl\/worksheets\/sheet1\.xml$/i.test(k))
    || Object.keys(entries).find(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
  if (!sheetKey) throw new Error('No worksheet found in ' + file.name);
  const sDoc = parser.parseFromString(entries[sheetKey], 'application/xml');
  const rows = [];
  sDoc.querySelectorAll('sheetData > row').forEach(rowEl => {
    const arr = [];
    rowEl.querySelectorAll('c').forEach(c => {
      const r = c.getAttribute('r') || '', t = c.getAttribute('t') || '';
      const vEl = c.querySelector('v'), isEl = c.querySelector('is');
      let val = '';
      if (t === 's' && vEl) val = shared[parseInt(vEl.textContent, 10)] || '';
      else if (t === 'inlineStr' && isEl) val = isEl.textContent || '';
      else if (vEl) val = vEl.textContent || '';
      arr[colRefToIndex(r)] = val;
    });
    if (arr.some(v => String(v || '').trim() !== '')) rows.push(arr);
  });
  return rows;
}

function parseCsvToRows(text) {
  const rows = [];
  let row = [], cur = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else {
      if (ch === '"') inQ = true;
      else if (ch === ',') { row.push(cur); cur = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cur);
        if (row.some(c => c.trim() !== '')) rows.push(row);
        row = []; cur = '';
      } else cur += ch;
    }
  }
  row.push(cur);
  if (row.some(c => c.trim() !== '')) rows.push(row);
  return rows;
}

const COL_SYNONYMS = {
  tag: ['cable tag', 'tag no', 'tag', 'cable id', 'item tag', 'equipment tag', 'instrument tag', 'inst tag', 'loop tag', 'tag number', 'load tag'],
  cableTag: ['cable tag', 'cable no', 'cable id', 'signal cable'],
  size: ['cable size', 'size', 'conductor size', 'spec', 'cable spec', 'description', 'cable type'],
  length: ['length', 'length (m)', 'length_m', 'qty', 'quantity', 'qty (m)', 'total length'],
  voltage: ['voltage', 'voltage (v)', 'rated voltage'],
  loadKw: ['load', 'load (kw)', 'load_kw', 'power', 'power (kw)', 'kw', 'rated kw', 'absorbed kw'],
  currentA: ['current', 'current (a)', 'flc', 'flc (a)', 'amps'],
  breakerA: ['breaker', 'breaker (a)', 'cb', 'cb rating', 'mccb', 'mcb', 'breaker size', 'feeder rating', 'protection rating'],
  signalType: ['io type', 'i/o type', 'signal', 'signal type', 'type', 'io', 'i/o'],
  area: ['area', 'zone', 'hazardous area', 'area classification', 'ex zone'],
  exRating: ['ex rating', 'ex protection', 'protection', 'gland', 'armor', 'certification'],
  shielding: ['shield', 'shielding', 'screen', 'screening', 'is/os'],
  system: ['system', 'plc', 'dcs', 'sis', 'esd', 'panel', 'cabinet']
};

function parseNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const m = String(v).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

function rowsToRecords(rawRows, fileName) {
  if (rawRows.length < 2) return [];
  let bestIdx = 0, bestMap = {};
  for (let i = 0; i < Math.min(10, rawRows.length); i++) {
    const hdr = rawRows[i].map(c => String(c || '').trim().toLowerCase().replace(/\s+/g, ' '));
    const map = {};
    for (const [k, aliases] of Object.entries(COL_SYNONYMS)) {
      let idx = hdr.findIndex(h => aliases.includes(h));
      if (idx < 0) idx = hdr.findIndex(h => aliases.some(a => a.length >= 3 && h.includes(a)));
      if (idx >= 0) map[k] = idx;
    }
    if (Object.keys(map).length > Object.keys(bestMap).length) { bestMap = map; bestIdx = i; }
  }
  if (bestMap.tag === undefined) throw new Error(`No Tag column detected in ${fileName}`);
  const out = [];
  for (let r = bestIdx + 1; r < rawRows.length; r++) {
    const row = rawRows[r];
    const tag = String(row[bestMap.tag] || '').trim().toUpperCase();
    if (!tag) continue;
    out.push({
      rowNum: r + 1, tag,
      cableTag: bestMap.cableTag !== undefined ? String(row[bestMap.cableTag] || '').trim().toUpperCase() : '',
      size: bestMap.size !== undefined ? String(row[bestMap.size] || '').trim() : '',
      length: bestMap.length !== undefined ? parseNum(row[bestMap.length]) : null,
      voltage: bestMap.voltage !== undefined ? parseNum(row[bestMap.voltage]) : null,
      loadKw: bestMap.loadKw !== undefined ? parseNum(row[bestMap.loadKw]) : null,
      currentA: bestMap.currentA !== undefined ? parseNum(row[bestMap.currentA]) : null,
      breakerA: bestMap.breakerA !== undefined ? parseNum(row[bestMap.breakerA]) : null,
      signalType: bestMap.signalType !== undefined ? String(row[bestMap.signalType] || '').trim().toUpperCase() : '',
      area: bestMap.area !== undefined ? String(row[bestMap.area] || '').trim() : '',
      exRating: bestMap.exRating !== undefined ? String(row[bestMap.exRating] || '').trim() : '',
      shielding: bestMap.shielding !== undefined ? String(row[bestMap.shielding] || '').trim().toUpperCase() : '',
      system: bestMap.system !== undefined ? String(row[bestMap.system] || '').trim().toUpperCase() : ''
    });
  }
  return out;
}

// ================= 3. DETERMINISTIC FULL E&I AUDIT ENGINE =================
const OFFER_RULES = [
  [/\b(exclud(?:ed|es|ing)|exclusion[s]?|not\s+included)\b/i, 'CRITICAL', 'Exclusion / Not Included', 'Verify scope boundary; Contractor may be shifting mandatory scope to Company.'],
  [/\b(by\s+others|company\s+scope|client\s+scope|owner\s+to\s+provide)\b/i, 'CRITICAL', 'Scope Shift (By Others)', 'Hidden scope transfer back to Owner. Challenge against ITB/RFP.'],
  [/\b(deviation[s]?|exception[s]?|clarification[s]?)\b/i, 'MAJOR', 'Technical Deviation', 'Check whether deviation violates Company mandatory specs or IEC/API.'],
  [/\b(fat\s+not\s+included|witness(?:ing)?\s+at\s+extra)\b/i, 'CRITICAL', 'FAT / Witnessing Excluded', 'Factory Acceptance Test witnessing must be included in lump-sum price.'],
  [/\b(spare\s+parts?\s+(?:not\s+included|excluded|optional)|commissioning\s+spares?\s+excluded)\b/i, 'MAJOR', 'Spare Parts Excluded', 'Confirm 2-year operational & commissioning spares compliance.'],
  [/\b(as[- ]built\s+drawings?\s+excluded|calibration\s+certificate[s]?\s+extra)\b/i, 'CRITICAL', 'Mandatory Docs Excluded', 'As-Built, Calibration, and ATEX/IECEx certificates are non-negotiable.'],
  [/\b(price\s+escalation|copper\s+adjustment|validity\s*[:\-]?\s*(?:7|10|14|15)\s*days)\b/i, 'MINOR', 'Escalation / Short Validity', 'Flag commercial risk to Contracts team before award.']
];

function runAuditEngine({ projectName, scheduleRows, bomRows, loadListRows, instIndexRows, ioListRows, docTexts, ambient = 50, grouped = 3 }) {
  const findings = [], vdResults = [], loopResults = [], offerTraps = [];
  let fid = 1;
  const add = (discipline, severity, category, docRef, tag, desc, std, action) => {
    findings.push({ id: `SG-${String(fid++).padStart(3, '0')}`, discipline, severity, category, docRef, tag, desc, std, action });
  };

  // --- A. CABLE SCHEDULE & BOM RECONCILIATION ---
  const schedMap = new Map();
  for (const r of (scheduleRows || [])) {
    if (schedMap.has(r.tag)) add('E&I', 'MAJOR', 'Duplicate Tag', `Schedule Row ${r.rowNum}`, r.tag, `Duplicate cable tag '${r.tag}' in Cable Schedule.`, 'Drafting Spec', 'Remove duplicate entry.');
    else schedMap.set(r.tag, r);
  }
  const bomMap = new Map();
  for (const r of (bomRows || [])) bomMap.set(r.tag, r);

  if (schedMap.size && bomMap.size) {
    for (const [tag, s] of schedMap.entries()) {
      if (!bomMap.has(tag)) {
        add('E&I', 'CRITICAL', 'Missing from BOM', `Schedule Row ${s.rowNum}`, tag, `Cable '${tag}' (${s.size}) is in Schedule but MISSING from Vendor BOM.`, 'Contract Scope', 'Include in BOM at no extra cost.');
        continue;
      }
      const b = bomMap.get(tag);
      const sp = parseCableSpec(s.size), bp = parseCableSpec(b.size);
      if (sp && bp && (sp.size !== bp.size || sp.cores !== bp.cores)) {
        const sev = bp.size < sp.size ? 'CRITICAL' : 'MAJOR';
        add('E&I', sev, 'Size/Core Mismatch', `Sched R${s.rowNum} vs BOM R${b.rowNum}`, tag, `Schedule specifies '${sp.canonical}', BOM lists '${bp.canonical}'.`, 'IEC 60364-5-52', `Align BOM to ${sp.canonical}.`);
      }
      if (s.length && b.length && s.length > 0) {
        const diff = ((b.length - s.length) / s.length) * 100;
        if (diff < -10) add('E&I', 'MAJOR', 'Quantity Shortage', `Sched R${s.rowNum} vs BOM R${b.rowNum}`, tag, `BOM length (${b.length}m) is ${Math.abs(diff).toFixed(1)}% shorter than Schedule (${s.length}m).`, 'MTO Accuracy', `Increase BOM to >= ${s.length}m.`);
        else if (diff > 25) add('E&I', 'MINOR', 'Excess Quantity', `Sched R${s.rowNum} vs BOM R${b.rowNum}`, tag, `BOM length (${b.length}m) exceeds Schedule (${s.length}m) by ${diff.toFixed(1)}%.`, 'Commercial Audit', 'Justify excess allowance.');
      }
    }
    for (const [tag, b] of bomMap.entries()) {
      if (!schedMap.has(tag)) add('E&I', 'MINOR', 'Orphan BOM Item', `BOM Row ${b.rowNum}`, tag, `Item '${tag}' (${b.size}) appears in BOM but not in Cable Schedule.`, 'Doc Consistency', 'Confirm if spare/deleted.');
    }
  }

  // --- B. ELECTRICAL: IEC 60364-5-52, EX ZONE, AND MCC LOAD LIST / BREAKER SIZING ---
  const vdMap = new Map();
  for (const [tag, s] of schedMap.entries()) {
    const sp = parseCableSpec(s.size);
    const areaUp = s.area.toUpperCase(), exUp = `${s.exRating} ${s.size}`.toUpperCase();
    if (/(ZONE 0|ZONE 1|DIV 1)/.test(areaUp) && !/(EX D|EX E|EX I|EXD|EXE|EXI|ATEX|IECEX|SWA|ARM)/.test(exUp)) {
      add('E&I', 'CRITICAL', 'Ex Non-Compliance', `Schedule Row ${s.rowNum}`, tag, `Item in '${s.area}' lacks verified Ex protection / armoring ('${s.exRating || s.size}').`, 'IEC 60079-14', 'Specify armored SWA cable & Ex certified glands.');
    }
    if (sp && !sp.isPair && s.length && (s.loadKw || s.currentA)) {
      const vd = calcVoltageDrop({ tag, size: sp.size, length: s.length, voltage: s.voltage || 400, loadKw: s.loadKw, currentA: s.currentA, ambient, grouped });
      if (vd) {
        vd.breakerA = s.breakerA || null;
        vdResults.push(vd);
        vdMap.set(tag, vd);
        if (!vd.ampPass) add('Electrical', 'CRITICAL', 'Ampacity Overload', `Schedule Row ${s.rowNum}`, tag, `Current (${vd.currentA}A) exceeds derated ampacity (${vd.deratedAmp}A at ${ambient}°C) for ${vd.size}mm2.`, 'IEC 60364-5-52', `Upsize to >= ${vd.rec || 'parallel'} mm2.`);
        if (!vd.vdPass) add('Electrical', 'MAJOR', 'Excessive Voltage Drop', `Schedule Row ${s.rowNum}`, tag, `Voltage drop is ${vd.vdPct}% (> 5% limit) over ${vd.length}m.`, 'IEC 60364-5-52', `Upsize to >= ${vd.rec || 'larger'} mm2.`);
      }
    }
  }

  // MCC Load List vs Breaker Sizing & Cable Coordination (Ib <= In <= Iz)
  for (const ld of (loadListRows || [])) {
    const cTag = ld.cableTag || ld.tag;
    const sched = schedMap.get(cTag) || schedMap.get(ld.tag);
    const voltage = ld.voltage || (sched ? sched.voltage : 400) || 400;
    const phases = voltage <= 250 ? 1 : 3;
    let ib = ld.currentA;
    if (!ib && ld.loadKw) ib = +((ld.loadKw * 1000) / ((phases === 3 ? Math.sqrt(3) : 1) * voltage * 0.85)).toFixed(2);
    const breaker = ld.breakerA;

    if (schedMap.size && !sched) {
      add('Electrical', 'CRITICAL', 'Load Missing Cable', `Load List Row ${ld.rowNum}`, ld.tag, `MCC load '${ld.tag}' (${ld.loadKw || '?'} kW) has no matching cable in Cable Schedule.`, 'MCC / Cable Alignment', 'Add feeder cable to Cable Schedule & BOM.');
    }

    const vd = vdMap.get(cTag) || vdMap.get(ld.tag);
    if (vd && breaker) vd.breakerA = breaker;

    if (ib && breaker) {
      // Check 1: Breaker undersized (In < 1.15 * Ib)
      if (breaker < ib * 1.15) {
        add('Electrical', 'CRITICAL', 'Breaker Undersized (In < Ib)', `Load List Row ${ld.rowNum}`, ld.tag, `MCC Breaker (${breaker}A) is undersized for load FLC (${ib}A). Risk of nuisance tripping.`, 'IEC 60364-4-43', `Increase breaker to minimum ${nextStandardBreaker(ib * 1.25)}A.`);
      }
      // Check 2: Cable unprotected (In > Iz)
      if (vd && breaker > vd.deratedAmp) {
        add('Electrical', 'CRITICAL', 'Breaker Exceeds Cable Iz (In > Iz)', `Load List R${ld.rowNum} vs Cable ${vd.tag}`, ld.tag, `MCC Breaker (${breaker}A) exceeds derated cable ampacity Iz (${vd.deratedAmp}A for ${vd.size}mm2). Cable is UNPROTECTED against overload!`, 'IEC 60364-4-43', `Either upsize cable so Iz >= ${breaker}A or reduce breaker rating if load permits.`);
      }
    }
    if (sched && ld.loadKw && sched.loadKw && Math.abs(ld.loadKw - sched.loadKw) / ld.loadKw > 0.1) {
      add('Electrical', 'MAJOR', 'Load Rating Mismatch', `Load List R${ld.rowNum} vs Sched R${sched.rowNum}`, ld.tag, `Load List shows ${ld.loadKw} kW while Cable Schedule shows ${sched.loadKw} kW.`, 'Design Consistency', 'Reconcile motor/load kW across Load List and Cable Schedule.');
    }
  }

  // --- C. INSTRUMENTATION: INSTRUMENT INDEX vs I/O LIST + SHIELDING (IS/OS) + 4-20mA LOOP ---
  const instMap = new Map();
  for (const r of (instIndexRows || [])) instMap.set(r.tag, r);
  const ioMap = new Map();
  for (const r of (ioListRows || [])) ioMap.set(r.tag, r);

  if (instMap.size && ioMap.size) {
    for (const [tag, inst] of instMap.entries()) {
      const sig = inst.signalType;
      const isLocalOnly = /(PG|TG|LG|PSV|PRV|LOCAL|GAUGE)/.test(tag) || /LOCAL/.test(sig);
      if (!ioMap.has(tag) && !isLocalOnly) {
        add('Instrumentation', 'CRITICAL', 'Missing from I/O List', `Inst Index Row ${inst.rowNum}`, tag, `Field instrument '${tag}' (${sig || 'Signal'}) is in Instrument Index but MISSING from PLC/DCS I/O List.`, 'ISA-5.1 / I&C Scope', 'Add channel to I/O List & verify spare PLC/DCS cards.');
      } else if (ioMap.has(tag)) {
        const io = ioMap.get(tag);
        if (sig && io.signalType && sig !== io.signalType) {
          add('Instrumentation', 'CRITICAL', 'I/O Signal Type Mismatch', `Inst R${inst.rowNum} vs I/O R${io.rowNum}`, tag, `Instrument Index lists '${sig}', but I/O List assigns '${io.signalType}'.`, 'I&C Engineering Spec', 'Align signal type (AI/AO/DI/DO) before marshalling cabinet FAT.');
        }
      }
    }
    for (const [tag, io] of ioMap.entries()) {
      if (!instMap.has(tag) && !/SPARE/.test(tag)) {
        add('Instrumentation', 'MAJOR', 'Orphan I/O Channel', `I/O List Row ${io.rowNum}`, tag, `Tag '${tag}' (${io.signalType}) exists in I/O List but is missing from Instrument Index.`, 'Doc Consistency', 'Confirm if deleted instrument or add to Instrument Index.');
      }
    }
  }

  // Shielding (IS/OS) & 4-20mA Loop Resistance Checks across Instrument Index / I/O List
  const allInst = instMap.size ? Array.from(instMap.values()) : Array.from(ioMap.values());
  for (const inst of allInst) {
    const sig = inst.signalType || (ioMap.get(inst.tag)?.signalType) || '';
    const isAnalog = /(AI|AO|4-20|4–20|HART|RTD|TC|ANALOG)/.test(sig) || /^(PT|TT|FT|LT|AT|PV|TV|FV|LV)/.test(inst.tag);
    const cTag = inst.cableTag || inst.tag;
    const sched = schedMap.get(cTag) || schedMap.get(inst.tag);
    const specStr = `${inst.size} ${inst.shielding} ${sched ? sched.size : ''}`.toUpperCase();
    const sp = parseCableSpec(specStr);
    const lengthM = inst.length || (sched ? sched.length : null);
    const exText = `${inst.area} ${inst.exRating} ${sched ? sched.exRating : ''}`.toUpperCase();
    const isExi = /(EX\s*I|IS\b|INTRINSIC|ZONE\s*0|ZONE\s*1)/.test(exText);

    // Shielding check for Analog / Multipair cables
    if (isAnalog && specStr.trim()) {
      const isMultiPair = sp && sp.isPair && sp.cores > 1;
      if (isMultiPair && !/(IS\/OS|ISOS|I\/OS|INDIVIDUAL)/.test(specStr)) {
        add('Instrumentation', 'MAJOR', 'Missing IS/OS Shielding', `Inst/Cable (${inst.tag})`, inst.tag, `Multipair analog cable ('${specStr.trim()}') lacks Individual & Overall Screen (IS/OS). Risk of 4-20mA/HART crosstalk.`, 'IEC 60079-14 / I&C Spec', 'Specify IS/OS screened multipair cable for all analog signals.');
      } else if (!/(OS|IS\/OS|SCR|SHIELD|SHLD)/.test(specStr)) {
        add('Instrumentation', 'MAJOR', 'Unshielded Analog Cable', `Inst/Cable (${inst.tag})`, inst.tag, `Analog instrument '${inst.tag}' (${sig || '4-20mA'}) has no cable screen/shield specified.`, 'EMC / I&C Spec', 'Specify overall shielded (OS) or IS/OS twisted-pair cable.');
      }
    }

    // 4-20mA Loop Resistance & Minimum Transmitter Voltage Check
    if (isAnalog && lengthM && lengthM > 0) {
      const sz = sp ? sp.size : 1.5;
      const lp = calc420Loop({ tag: inst.tag, sizeMm2: sz, lengthM, isExi });
      loopResults.push(lp);
      if (!lp.pass) {
        add('Instrumentation', 'CRITICAL', '4-20mA Loop Voltage Failure', `Inst Loop (${inst.tag})`, inst.tag, `Total loop resistance (${lp.rTotal} Ω over ${lengthM}m, ${sz}mm2) drops voltage to ${lp.vTxAvail}V (< ${lp.minTxV}V min transmitter voltage).`, 'NAMUR NE43 / Loop Design', 'Upsize instrument cable to 1.5/2.5 mm2 or use lower-drop IS barrier.');
      }
    }
  }

  // --- D. PDF / WORD / TXT / DXF CONTRACTUAL TRAP SCAN ---
  for (const docItem of (docTexts || [])) {
    if (!docItem.text) continue;
    const seen = new Set();
    docItem.text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).forEach(line => {
      for (const [rx, sev, label, risk] of OFFER_RULES) {
        if (rx.test(line)) {
          const k = label + ':' + line.slice(0, 50).toLowerCase();
          if (seen.has(k)) continue;
          seen.add(k);
          const snip = line.length > 200 ? line.slice(0, 197) + '...' : line;
          offerTraps.push({ sev, label, snip, risk, source: docItem.name });
          add('Commercial', sev, `Doc Trap: ${label}`, docItem.name, 'PDF / Word / Doc', `Detected clause: "${snip}"`, 'ITB / Contract', risk);
        }
      }
    });
  }

  const crit = findings.filter(f => f.severity === 'CRITICAL').length;
  const maj = findings.filter(f => f.severity === 'MAJOR').length;
  const min = findings.filter(f => f.severity === 'MINOR').length;
  const score = Math.max(0, Math.min(100, +(100 - (crit * 10 + maj * 4 + min * 1.5)).toFixed(1)));

  const emailLines = [
    `Subject: ${projectName} — E&I Technical Submittal Review & Discrepancies (Action Required)`,
    '', 'Dear Contractor / Vendor Team,', '',
    `BLUF: Company has completed the E&I technical audit for ${projectName}. The submittal CANNOT be approved due to ${crit} Critical and ${maj} Major discrepancies across Electrical, Instrumentation, and Commercial documents (Compliance Score: ${score}%).`,
    '', 'Key Critical Findings:'
  ];
  findings.filter(f => f.severity === 'CRITICAL').slice(0, 8).forEach(f => emailLines.push(`- [${f.id} | ${f.discipline}] (${f.tag}): ${f.desc} -> ${f.action}`));
  if (offerTraps.length) emailLines.push('', `Commercial Flags: ${offerTraps.length} unauthorized exclusion/deviation clauses detected in Offer/Specs. All unapproved deviations are rejected.`);
  emailLines.push('', 'Please resolve all CRS items and resubmit within 3 working days at no cost or schedule impact to Company.', '', 'Best regards,', 'E&I Project Engineering Team');

  return {
    projectName, timestamp: new Date().toLocaleString(), ambient, grouped,
    score, crit, maj, min, findings, vdResults, loopResults, offerTraps, visionNotes: '', email: emailLines.join('\n')
  };
}

// ================= 4. HYBRID AI VISION & EMAIL POLISH =================
async function analyzeDrawingsWithGemini(images) {
  const provider = localStorage.getItem('sg_provider') || 'none';
  const key = (localStorage.getItem('sg_key') || '').trim();
  if (!images.length || provider !== 'gemini' || !key || !navigator.onLine) return { notes: '', crsItems: [] };

  const parts = [{
    text: `You are a Senior E&I Project Engineer auditing SLD/P&ID drawings, Datasheets, or Scanned Offers.
Return ONLY valid JSON with this exact schema (no markdown fences):
{
  "summary": "Brief bulleted technical summary of extracted tags, ratings, Ex markings",
  "findings": [
    {
      "discipline": "Electrical|Instrumentation|Drawing/Vision",
      "severity": "CRITICAL|MAJOR|MINOR",
      "category": "Drawing Discrepancy|Ex Marking|Breaker/Cable|Offer Exclusion",
      "tag": "Tag or Drawing Ref",
      "desc": "Clear technical finding from the drawing/scan",
      "std": "IEC 60364 / IEC 60079 / ISA-5.1",
      "action": "Required contractor action"
    }
  ]
}`
  }];
  images.slice(0, 4).forEach(img => parts.push({ inline_data: { mime_type: img.mime, data: img.b64 } }));

  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(key)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts }] })
    });
    const d = await r.json();
    const raw = (d.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    try {
      const parsed = JSON.parse(cleaned);
      return { notes: parsed.summary || raw, crsItems: Array.isArray(parsed.findings) ? parsed.findings : [] };
    } catch (_) {
      return { notes: raw, crsItems: [] };
    }
  } catch (e) {
    return { notes: `Vision analysis skipped (${e.message}).`, crsItems: [] };
  }
}

function recalcReportMetrics(rep) {
  rep.crit = rep.findings.filter(f => f.severity === 'CRITICAL').length;
  rep.maj = rep.findings.filter(f => f.severity === 'MAJOR').length;
  rep.min = rep.findings.filter(f => f.severity === 'MINOR').length;
  rep.score = Math.max(0, Math.min(100, +(100 - (rep.crit * 10 + rep.maj * 4 + rep.min * 1.5)).toFixed(1)));
}

async function polishWithAI(rep) {
  const provider = localStorage.getItem('sg_provider') || 'none';
  const key = (localStorage.getItem('sg_key') || '').trim();
  if (provider === 'none' || !key || !navigator.onLine) return null;

  const compact = rep.findings.slice(0, 18).map(f => `[${f.id}|${f.discipline}|${f.severity}] ${f.tag}: ${f.desc}`).join('\n');
  const prompt = `You are a Senior E&I Owner Engineer (Oil & Gas). Draft a sharp, concise BLUF English contractual email based ONLY on these verified E&I audit findings:\nProject: ${rep.projectName} | Score: ${rep.score}%\n${compact}`;

  try {
    if (provider === 'gemini') {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(key)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
      });
      const d = await r.json();
      return d.candidates?.[0]?.content?.parts?.[0]?.text || null;
    }
    if (provider === 'groq' || provider === 'openrouter') {
      const url = provider === 'groq' ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://openrouter.ai/api/v1/chat/completions';
      const model = provider === 'groq' ? 'llama-3.3-70b-versatile' : 'meta-llama/llama-3.3-70b-instruct:free';
      const r = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0.2 })
      });
      const d = await r.json();
      return d.choices?.[0]?.message?.content || null;
    }
  } catch (_) {}
  return null;
}

// ================= 5. 5-TAB EXECUTIVE EXCEL EXPORTER & INDEXEDDB =================
function escXml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildExcelXml(rep) {
  const rowXml = (cells, style = 'sCell') => '<Row>' + cells.map(c => `<Cell ss:StyleID="${style}"><Data ss:Type="String">${escXml(c)}</Data></Cell>`).join('') + '</Row>';
  const crsRows = [rowXml(['ID', 'Discipline', 'Severity', 'Category', 'Doc Ref', 'Tag', 'Description', 'Standard', 'Required Action', 'Status'], 'sHdr')];
  rep.findings.forEach(f => {
    const st = f.severity === 'CRITICAL' ? 'sCrit' : (f.severity === 'MAJOR' ? 'sMaj' : 'sCell');
    crsRows.push(rowXml([f.id, f.discipline, f.severity, f.category, f.docRef, f.tag, f.desc, f.std, f.action, 'OPEN'], st));
  });
  const vdRows = [rowXml(['Tag', 'Size (mm2)', 'Voltage (V)', 'Load (kW)', 'Current Ib (A)', 'Breaker In (A)', 'Derated Iz (A)', 'VD (%)', 'Amp Check', 'VD Check', 'Rec Cable', 'Rec Breaker'], 'sHdr')];
  rep.vdResults.forEach(v => vdRows.push(rowXml([v.tag, v.size, v.voltage, v.loadKw, v.currentA, v.breakerA || 'N/A', v.deratedAmp, v.vdPct, v.ampPass ? 'PASS' : 'FAIL', v.vdPass ? 'PASS' : 'FAIL', v.rec ? v.rec + ' mm2' : 'OK', v.recBreaker + ' A'])));
  const loopRows = [rowXml(['Inst Tag', 'Size (mm2)', 'Length (m)', 'R_Cable (Ohm)', 'R_Load (Ohm)', 'R_Barrier (Ohm)', 'R_Total (Ohm)', 'V_Tx Avail (V)', 'Min V_Tx (V)', 'Status'], 'sHdr')];
  rep.loopResults.forEach(l => loopRows.push(rowXml([l.tag, l.sizeMm2, l.lengthM, l.rCable, l.rLoad, l.rBarrier, l.rTotal, l.vTxAvail, l.minTxV, l.pass ? 'PASS' : 'FAIL'], l.pass ? 'sCell' : 'sCrit')));
  const trapRows = [rowXml(['Source', 'Severity', 'Trap Category', 'Extracted Clause', 'Risk Note'], 'sHdr')];
  rep.offerTraps.forEach(t => trapRows.push(rowXml([t.source || 'Doc', t.sev, t.label, t.snip, t.risk])));

  return `<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles>
  <Style ss:ID="sHdr"><Font ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#1B365D" ss:Pattern="Solid"/></Style>
  <Style ss:ID="sCell"><Alignment ss:WrapText="1"/></Style>
  <Style ss:ID="sCrit"><Font ss:Bold="1" ss:Color="#B71C1C"/><Interior ss:Color="#FDE2E1" ss:Pattern="Solid"/><Alignment ss:WrapText="1"/></Style>
  <Style ss:ID="sMaj"><Font ss:Bold="1" ss:Color="#856404"/><Interior ss:Color="#FFF3CD" ss:Pattern="Solid"/><Alignment ss:WrapText="1"/></Style>
</Styles>
<Worksheet ss:Name="Executive Summary"><Table>
  ${rowXml(['Project', rep.projectName], 'sHdr')}
  ${rowXml(['Timestamp', rep.timestamp])}
  ${rowXml(['Compliance Score', rep.score + '%'])}
  ${rowXml(['Critical Findings', rep.crit], 'sCrit')}
  ${rowXml(['Major Findings', rep.maj], 'sMaj')}
  ${rowXml(['Minor Findings', rep.min])}
</Table></Worksheet>
<Worksheet ss:Name="CRS Findings"><Table>${crsRows.join('')}</Table></Worksheet>
<Worksheet ss:Name="Electrical & Breakers"><Table>${vdRows.join('')}</Table></Worksheet>
<Worksheet ss:Name="Instrumentation & Loop"><Table>${loopRows.join('')}</Table></Worksheet>
<Worksheet ss:Name="Doc Red Flags"><Table>${trapRows.join('')}</Table></Worksheet>
</Workbook>`;
}

let lastReport = null;

function openDB() {
  return new Promise((res, rej) => {
    const req = indexedDB.open('SpecGuardDB_v21', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('audits', { keyPath: 'id', autoIncrement: true });
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

async function saveHistory(rep) {
  const db = await openDB();
  const tx = db.transaction('audits', 'readwrite');
  tx.objectStore('audits').add({ projectName: rep.projectName, timestamp: rep.timestamp, score: rep.score, crit: rep.crit, maj: rep.maj, min: rep.min });
}

async function loadHistory() {
  const db = await openDB();
  const tx = db.transaction('audits', 'readonly');
  const req = tx.objectStore('audits').getAll();
  req.onsuccess = () => {
    const rows = (req.result || []).reverse();
    const box = document.getElementById('history_list');
    box.innerHTML = rows.length ? rows.map(r => `<div class="finding ${r.crit > 0 ? 'CRITICAL' : 'MINOR'}"><strong>${r.projectName}</strong> (${r.score}%)<br><span class="small">${r.timestamp} | Crit:${r.crit} Maj:${r.maj} Min:${r.min}</span></div>`).join('') : '<p class="small">No offline audits saved yet.</p>';
  };
}

function fileToBase64(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result.split(',')[1]);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
}

async function readTabularFile(file) {
  if (!file) return [];
  if (file.name.toLowerCase().endsWith('.csv')) return rowsToRecords(parseCsvToRows(await file.text()), file.name);
  if (file.name.toLowerCase().endsWith('.xlsx')) return rowsToRecords(await parseXlsxToRows(file), file.name);
  return [];
}

async function handleFolderOrFiles() {
  const status = document.getElementById('audit_status');
  const folderFiles = Array.from(document.getElementById('folder_input').files || []);
  const manualDocs = Array.from(document.getElementById('file_docs').files || []);
  const allDocs = [...folderFiles, ...manualDocs];

  const isTab = (f) => /\.(xlsx|csv)$/i.test(f.name);
  const schedFile = document.getElementById('file_schedule').files[0] || folderFiles.find(f => isTab(f) && /sched|cable/i.test(f.name));
  const bomFile = document.getElementById('file_bom').files[0] || folderFiles.find(f => isTab(f) && /bom|mto|boq|material/i.test(f.name));
  const loadFile = document.getElementById('file_loadlist').files[0] || folderFiles.find(f => isTab(f) && /load|mcc|breaker|panel/i.test(f.name));
  const instFile = document.getElementById('file_inst').files[0] || folderFiles.find(f => isTab(f) && /inst|index/i.test(f.name));
  const ioFile = document.getElementById('file_io').files[0] || folderFiles.find(f => isTab(f) && /(i_?o|plc|dcs|signal)/i.test(f.name));

  const pdfFiles = allDocs.filter(f => /\.pdf$/i.test(f.name));
  const docxFiles = allDocs.filter(f => /\.docx$/i.test(f.name));
  const txtFiles = allDocs.filter(f => /\.txt$/i.test(f.name));
  const dxfFiles = allDocs.filter(f => /\.dxf$/i.test(f.name));
  const imgFiles = allDocs.filter(f => /\.(png|jpe?g|webp)$/i.test(f.name));

  if (!schedFile && !bomFile && !loadFile && !instFile && !ioFile && !pdfFiles.length && !docxFiles.length && !txtFiles.length && !dxfFiles.length && !imgFiles.length) {
    status.textContent = 'Select a project folder or upload E&I Excel/Word/PDF/Drawing files.';
    return;
  }

  try {
    status.textContent = 'Running Full E&I Offline Audit (Electrical + Instrumentation + Docs)...';
    const [scheduleRows, bomRows, loadListRows, instIndexRows, ioListRows] = await Promise.all([
      readTabularFile(schedFile),
      readTabularFile(bomFile),
      readTabularFile(loadFile),
      readTabularFile(instFile),
      readTabularFile(ioFile)
    ]);

    const docTexts = [], visionImages = [];
    for (const f of docxFiles) docTexts.push({ name: f.name, text: await parseDocxToText(f) });
    for (const f of txtFiles) docTexts.push({ name: f.name, text: await f.text() });
    for (const f of dxfFiles) docTexts.push({ name: f.name, text: await parseDxfTags(f) });
    for (const f of pdfFiles) {
      const pdfRes = await parsePdfFile(f);
      if (pdfRes.text) docTexts.push({ name: f.name, text: pdfRes.text });
      pdfRes.pageImages.forEach(img => visionImages.push(img));
    }
    for (const f of imgFiles.slice(0, 4)) {
      visionImages.push({ page: 1, b64: await fileToBase64(f), mime: f.type || 'image/jpeg', name: f.name });
    }

    const rep = runAuditEngine({
      projectName: document.getElementById('project_name').value || 'E&I Submittal Audit',
      scheduleRows, bomRows, loadListRows, instIndexRows, ioListRows, docTexts,
      ambient: parseFloat(document.getElementById('ambient_c').value || '50'),
      grouped: parseInt(document.getElementById('circuits_grouped').value || '3', 10)
    });

    if (visionImages.length) {
      status.textContent = `Audited locally. Analyzing ${visionImages.length} drawing/scanned page(s) via Gemini Vision & injecting into CRS...`;
      const vRes = await analyzeDrawingsWithGemini(visionImages);
      rep.visionNotes = vRes.notes;
      let nextId = rep.findings.length + 1;
      for (const vf of vRes.crsItems) {
        rep.findings.push({
          id: `SG-${String(nextId++).padStart(3, '0')}`,
          discipline: vf.discipline || 'Drawing/Vision',
          severity: ['CRITICAL', 'MAJOR', 'MINOR'].includes((vf.severity || '').toUpperCase()) ? vf.severity.toUpperCase() : 'MAJOR',
          category: vf.category || 'Drawing Vision Finding',
          docRef: 'AI Drawing/PDF Vision',
          tag: vf.tag || 'SLD/P&ID',
          desc: vf.desc || '',
          std: vf.std || 'Project Spec / IEC',
          action: vf.action || 'Verify & update drawing'
        });
      }
      if (vRes.crsItems.length) recalcReportMetrics(rep);
    }

    const aiEmail = await polishWithAI(rep);
    if (aiEmail) rep.email = aiEmail;

    lastReport = rep;
    await saveHistory(rep);
    renderReport(rep);
    status.textContent = `Done! Electrical + Instrumentation audit complete (${rep.findings.length} findings).`;
  } catch (err) {
    status.textContent = 'Error: ' + err.message;
  }
}

async function runDemo() {
  const scheduleRows = [
    { rowNum: 2, tag: 'P-101', size: '4C x 16mm2 SWA', length: 145, voltage: 400, loadKw: 30, currentA: null, area: 'Zone 1', exRating: 'Ex d IIB T3' },
    { rowNum: 3, tag: 'P-102', size: '4C x 10mm2 SWA', length: 210, voltage: 400, loadKw: 22, currentA: null, area: 'Zone 1', exRating: 'Ex d IIB T3' },
    { rowNum: 4, tag: 'P-103', size: '4C x 6mm2', length: 95, voltage: 400, loadKw: 7.5, currentA: null, area: 'Zone 1', exRating: 'None' },
    { rowNum: 5, tag: 'I-201', size: '4P x 0.75mm2 OS SWA', length: 650, voltage: 24, loadKw: 0, currentA: null, area: 'Zone 1', exRating: 'Ex i IIC' }
  ];
  const bomRows = [
    { rowNum: 2, tag: 'P-101', size: '4C x 10mm2 SWA', length: 145 },
    { rowNum: 3, tag: 'P-102', size: '4C x 10mm2 SWA', length: 170 },
    { rowNum: 4, tag: 'P-103', size: '4C x 6mm2', length: 95 }
  ];
  const loadListRows = [
    { rowNum: 2, tag: 'P-101', cableTag: 'P-101', voltage: 400, loadKw: 30, currentA: 51, breakerA: 100 }, // 100A > Iz (65.9A)!
    { rowNum: 3, tag: 'P-102', cableTag: 'P-102', voltage: 400, loadKw: 22, currentA: 38, breakerA: 40 }   // 40A < 1.15*38A (43.7A)!
  ];
  const instIndexRows = [
    { rowNum: 2, tag: 'PT-201', cableTag: 'I-201', signalType: 'AI', size: '4P x 0.75mm2 OS SWA', length: 650, area: 'Zone 1', exRating: 'Ex i IIC' }, // Missing IS/OS + high loop resistance!
    { rowNum: 3, tag: 'TT-202', cableTag: 'I-202', signalType: 'AI', size: '1P x 1.5mm2 IS/OS SWA', length: 180, area: 'Zone 1', exRating: 'Ex i IIC' } // Missing from I/O list!
  ];
  const ioListRows = [
    { rowNum: 2, tag: 'PT-201', signalType: 'DI' } // Signal mismatch AI vs DI!
  ];
  const docTexts = [{
    name: 'Demo_Offer.pdf',
    text: 'Cable glands and trays are NOT INCLUDED and shall be provided by others.\nFAT witnessing at factory is excluded; witnessing at extra cost.'
  }];

  const rep = runAuditEngine({ projectName: 'Demo Full E&I (North Safa / M36)', scheduleRows, bomRows, loadListRows, instIndexRows, ioListRows, docTexts, ambient: 50, grouped: 3 });
  lastReport = rep;
  await saveHistory(rep);
  renderReport(rep);
  document.getElementById('audit_status').textContent = 'Full E&I Demo (Electrical + Breakers + Instrumentation + Loop) completed offline!';
}

function renderReport(r) {
  document.getElementById('results_box').style.display = 'block';
  document.getElementById('k_score').textContent = r.score + '%';
  document.getElementById('k_crit').textContent = r.crit;
  document.getElementById('k_maj').textContent = r.maj;
  document.getElementById('k_min').textContent = r.min;
  document.getElementById('email_preview').textContent = r.email;
  const vBox = document.getElementById('vision_card');
  if (r.visionNotes) { vBox.style.display = 'block'; document.getElementById('vision_preview').textContent = r.visionNotes; }
  else { vBox.style.display = 'none'; }
  document.getElementById('findings_list').innerHTML = r.findings.map(f => `
    <div class="finding ${f.severity}">
      <div><span class="pill ${f.severity}">${f.severity}</span><span class="pill DISC">${f.discipline}</span><strong>${f.id} — ${f.tag}</strong></div>
      <div style="margin:6px 0;font-size:13px;">${f.desc}</div>
      <div class="small">Ref: ${f.std} | Source: ${f.docRef} | Action: ${f.action}</div>
    </div>
  `).join('');
}

function downloadExcel() {
  if (!lastReport) return;
  const blob = new Blob([buildExcelXml(lastReport)], { type: 'application/vnd.ms-excel' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `SpecGuard_EI_CRS_${Date.now()}.xls`;
  a.click();
}

function copyEmail() {
  if (!lastReport) return;
  navigator.clipboard.writeText(lastReport.email);
  alert('Contractual email copied!');
}

function runIecCalc() {
  const d = calcVoltageDrop({
    tag: 'CALC',
    size: parseFloat(document.getElementById('c_size').value),
    length: parseFloat(document.getElementById('c_len').value),
    voltage: parseFloat(document.getElementById('c_volt').value),
    loadKw: parseFloat(document.getElementById('c_kw').value),
    ambient: parseFloat(document.getElementById('c_amb').value),
    grouped: parseInt(document.getElementById('c_grp').value, 10)
  });
  const box = document.getElementById('calc_out');
  if (!d) { box.innerHTML = '<div class="finding CRITICAL">Invalid IEC size or input values.</div>'; return; }
  box.innerHTML = `<div class="finding ${d.ampPass && d.vdPass ? '' : 'CRITICAL'}">
    <strong>FLC (Ib):</strong> ${d.currentA} A | <strong>Derated (Iz):</strong> ${d.deratedAmp} A (${d.ampPass ? 'PASS' : 'FAIL'})<br>
    <strong>Voltage Drop:</strong> ${d.vdV} V (${d.vdPct}%) — ${d.vdPass ? 'PASS' : 'FAIL'}<br>
    <strong>Rec. Cable:</strong> ${d.rec ? d.rec + ' mm²' : 'OK'} | <strong>Rec. MCC Breaker (In):</strong> ${d.recBreaker} A
  </div>`;
}

function runLoopCalc() {
  const l = calc420Loop({
    sizeMm2: parseFloat(document.getElementById('l_size').value),
    lengthM: parseFloat(document.getElementById('l_len').value),
    supplyV: parseFloat(document.getElementById('l_v').value),
    rLoad: parseFloat(document.getElementById('l_rload').value),
    rBarrier: parseFloat(document.getElementById('l_rbar').value),
    minTxV: parseFloat(document.getElementById('l_vmin').value),
    isExi: true
  });
  document.getElementById('loop_out').innerHTML = `<div class="finding ${l.pass ? '' : 'CRITICAL'}">
    <strong>Cable Loop R:</strong> ${l.rCable} Ω | <strong>Total Loop R:</strong> ${l.rTotal} Ω (Max: ${l.maxAllowedR} Ω)<br>
    <strong>Voltage @ Transmitter (20mA):</strong> ${l.vTxAvail} V (Min Req: ${l.minTxV} V) — <strong>${l.pass ? 'PASS' : 'FAIL'}</strong>
  </div>`;
}

function switchTab(name, btn) {
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('nav.bottom-nav button').forEach(b => b.classList.remove('active'));
  document.getElementById('tab-' + name).classList.add('active');
  btn.classList.add('active');
  if (name === 'history') loadHistory();
}

function saveSettings() {
  localStorage.setItem('sg_provider', document.getElementById('ai_provider').value);
  localStorage.setItem('sg_key', document.getElementById('ai_key').value);
  document.getElementById('settings_msg').textContent = 'API settings saved locally on device!';
}

window.addEventListener('DOMContentLoaded', () => {
  document.getElementById('ai_provider').value = localStorage.getItem('sg_provider') || 'none';
  document.getElementById('ai_key').value = localStorage.getItem('sg_key') || '';
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
});


// ================= 6. CABLE TRAY FILL & SIZING CALCULATOR (NEMA VE-1 / IEC) =================
const STANDARD_TRAY_WIDTHS = [100, 150, 200, 300, 450, 600, 750, 900];
let trayCables = [
  { label: '4C x 16mm² SWA', od: 21.5, qty: 6 },
  { label: '4C x 10mm² SWA', od: 18.2, qty: 4 },
  { label: '1P x 1.5mm² IS/OS SWA', od: 11.8, qty: 10 }
];

function renderTrayList() {
  const box = document.getElementById('tray_cable_list');
  if (!box) return;
  box.innerHTML = trayCables.map((c, idx) => `
    <div style="display:flex;justify-content:space-between;align-items:center;background:var(--bg);padding:8px 10px;border-radius:8px;margin-bottom:6px;font-size:12.5px;">
      <span><strong>${c.qty}x</strong> ${c.label} (OD: ${c.od} mm)</span>
      <button onclick="removeTrayCable(${idx})" style="background:none;border:none;color:var(--crit);font-weight:700;cursor:pointer;">✕</button>
    </div>
  `).join('');
}

function addTrayCable() {
  const label = document.getElementById('t_label').value.trim() || 'Cable';
  const od = parseFloat(document.getElementById('t_od').value);
  const qty = parseInt(document.getElementById('t_qty').value, 10);
  if (!od || od <= 0 || !qty || qty <= 0) return;
  trayCables.push({ label, od, qty });
  renderTrayList();
  runTrayCalc();
}

function removeTrayCable(idx) {
  trayCables.splice(idx, 1);
  renderTrayList();
  runTrayCalc();
}

function runTrayCalc() {
  const width = parseFloat(document.getElementById('t_width').value);
  const depth = parseFloat(document.getElementById('t_depth').value);
  const maxFillPct = parseFloat(document.getElementById('t_limit').value);
  const sparePct = parseFloat(document.getElementById('t_spare').value);

  let totalCableArea = 0;
  let singleLayerWidth = 0;
  for (const c of trayCables) {
    totalCableArea += c.qty * (Math.PI * Math.pow(c.od / 2, 2));
    singleLayerWidth += c.qty * c.od;
  }
  const designArea = totalCableArea * (1 + sparePct / 100);
  const trayArea = width * depth;
  const fillPct = trayArea > 0 ? +(designArea / trayArea * 100).toFixed(1) : 0;
  const pass = fillPct <= maxFillPct;

  const reqArea = designArea / (maxFillPct / 100);
  const reqWidth = reqArea / depth;
  const recWidth = STANDARD_TRAY_WIDTHS.find(w => w >= reqWidth) || `${Math.ceil(reqWidth / 100) * 100} (or 2 tiers)`;

  document.getElementById('tray_out').innerHTML = `
    <div class="finding ${pass ? '' : 'CRITICAL'}">
      <strong>Total Cable Area:</strong> ${totalCableArea.toFixed(0)} mm² (+${sparePct}% spare = ${designArea.toFixed(0)} mm²)<br>
      <strong>Tray Fill Ratio:</strong> <strong>${fillPct}%</strong> (Limit: ${maxFillPct}%) — <strong>${pass ? 'PASS' : 'OVERFILLED'}</strong><br>
      <strong>Single-Layer Width Needed:</strong> ${singleLayerWidth.toFixed(0)} mm | <strong>Rec. Min Tray Width:</strong> ${recWidth} mm
    </div>
  `;
}

window.addEventListener('DOMContentLoaded', () => { renderTrayList(); });
