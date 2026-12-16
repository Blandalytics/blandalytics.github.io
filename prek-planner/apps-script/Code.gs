/**
 * Backend for the PreK planner page (blandalytics.com/prek-planner/).
 *
 * The page keeps no data of its own: it reads the scope-and-sequence tab of the
 * Google Sheet this script is attached to, and writes every edit back to it.
 *
 * Layout the page expects on that tab:
 *   row 1      the title (A1)
 *   row 2      "Focus", "Child", then one month per column from C2
 *   rows 3+    two rows per subject: subject name in column A, first student's name in
 *              column B of the first row and second student's in the second row
 *   cells      one item per line. A cell merged over both rows is shared by both
 *              students; otherwise each row lists that student's items.
 *
 * Setup (once):
 *   1. In the sheet: Extensions > Apps Script. Replace the editor's contents with this file.
 *   2. Change PASSCODE below to the passcode people will type into the page.
 *   3. Deploy > New deployment > Select type: Web app.
 *      Execute as: Me.  Who has access: Anyone.  Deploy, then allow access when asked.
 *   4. Copy the Web app URL (it ends in /exec) into the page's setup screen.
 * After changing this file, publish it with Deploy > Manage deployments > Edit > Version:
 * New version, so the URL stays the same.
 */

const PASSCODE = 'CHANGE-ME';   // the passcode the page asks for
const SHEET_GID = 0;            // the tab's gid (the number after #gid= in its URL); Sheet1 is 0
const SPREADSHEET_ID = '';      // leave empty when this script was opened from the sheet itself

function doGet() {
  return out_({ ok: false, error: 'use_post' });
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return out_({ ok: false, error: 'bad_request' });
  }
  if (!PASSCODE || PASSCODE === 'CHANGE-ME') return out_({ ok: false, error: 'setup' });
  if (String(body.key || '') !== PASSCODE) return out_({ ok: false, error: 'passcode' });
  const sheet = sheet_();
  if (!sheet) return out_({ ok: false, error: 'no_tab' });
  const op = body.op;
  if (!op) return out_(Object.assign({ ok: true }, read_(sheet)));

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return out_({ ok: false, error: 'busy' });
  try {
    const cur = read_(sheet);
    if (op.type === 'cell') {
      const r = Number(op.r), c = Number(op.c);
      if (!(r >= 2 && c >= 2) || !lines_ok_(op.e) || !lines_ok_(op.w)) return out_({ ok: false, error: 'bad_request' });
      if (op.expect && !samePair_(pairLines_(cur, r, c), op.expect)) return out_(Object.assign({ ok: false, error: 'conflict' }, cur));
      writeCell_(sheet, r, c, op.e, op.w);
    } else if (op.type === 'grid') {
      if (op.expectHash && op.expectHash !== cur.hash) return out_(Object.assign({ ok: false, error: 'conflict' }, cur));
      if (!gridOk_(op.grid)) return out_({ ok: false, error: 'bad_request' });
      writeGrid_(sheet, cur, op.grid);
    } else {
      return out_({ ok: false, error: 'bad_request' });
    }
    SpreadsheetApp.flush();
    return out_(Object.assign({ ok: true }, read_(sheet)));
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) === 'big_merge' ? 'big_merge' : 'write_failed' });
  } finally {
    lock.releaseLock();
  }
}

/* ---------- reading ---------- */

function sheet_() {
  const ss = SPREADSHEET_ID ? SpreadsheetApp.openById(SPREADSHEET_ID) : SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return null;
  return ss.getSheets().filter(function (s) { return s.getSheetId() === SHEET_GID; })[0] || null;
}

function read_(sheet) {
  const rng = sheet.getDataRange();
  const values = rng.getDisplayValues();
  const merges = rng.getMergedRanges().map(function (m) {
    const r0 = m.getRow() - 1, c0 = m.getColumn() - 1;
    return { r0: r0, r1: r0 + m.getNumRows(), c0: c0, c1: c0 + m.getNumColumns() };
  }).sort(function (a, b) { return a.r0 - b.r0 || a.c0 - b.c0; });
  return {
    values: values,
    merges: merges,
    hash: digest_(JSON.stringify([values, merges])),
    tab: sheet.getName(),
    url: sheet.getParent().getUrl() + '#gid=' + sheet.getSheetId()
  };
}

function cellAt_(cur, r, c) {
  const row = cur.values[r];
  return row && row[c] != null ? String(row[c]) : '';
}
function mergeAt_(cur, r, c) {
  for (let i = 0; i < cur.merges.length; i++) {
    const m = cur.merges[i];
    if (r >= m.r0 && r < m.r1 && c >= m.c0 && c < m.c1) return m;
  }
  return null;
}
function split_(s) {
  return String(s || '').split('\n').map(function (x) { return x.trim(); }).filter(function (x) { return x; });
}
function pairLines_(cur, r, c) {
  const g = mergeAt_(cur, r, c), gw = mergeAt_(cur, r + 1, c);
  if (g && g === gw) { const l = split_(cellAt_(cur, g.r0, g.c0)); return { e: l, w: l }; }
  return {
    e: split_(g ? cellAt_(cur, g.r0, g.c0) : cellAt_(cur, r, c)),
    w: split_(gw ? cellAt_(cur, gw.r0, gw.c0) : cellAt_(cur, r + 1, c))
  };
}
function sameLines_(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function samePair_(a, b) { return !!b && sameLines_(a.e, b.e) && sameLines_(a.w, b.w); }
function lines_ok_(l) { return Array.isArray(l) && l.length < 200 && l.every(function (x) { return typeof x === 'string' && x.length < 2000; }); }
function gridOk_(g) {
  return g && typeof g.title === 'string' && g.names && Array.isArray(g.months) && Array.isArray(g.subjects) &&
    g.months.length > 0 && g.months.length < 60 && g.subjects.length < 100 &&
    g.subjects.every(function (s) {
      return typeof s.name === 'string' && Array.isArray(s.cells) && s.cells.length === g.months.length &&
        s.cells.every(function (x) { return x && lines_ok_(x.e) && lines_ok_(x.w); });
    });
}

/* ---------- writing ---------- */

function rt_(text) {
  // Rich text values are always stored as text, so "August 2027" or "1-2" never turn into dates.
  return SpreadsheetApp.newRichTextValue().setText(String(text || '')).build();
}

function writeCell_(sheet, r, c, e, w) {
  const pair = sheet.getRange(r + 1, c + 1, 2, 1);
  pair.getMergedRanges().forEach(function (m) {
    if (m.getRow() !== r + 1 || m.getNumRows() !== 2 || m.getColumn() !== c + 1 || m.getNumColumns() !== 1) throw new Error('big_merge');
    m.breakApart();
  });
  const shared = sameLines_(e, w);
  pair.setRichTextValues([[rt_(e.join('\n'))], [rt_(shared ? '' : w.join('\n'))]]);
  if (shared) pair.merge();
}

function writeGrid_(sheet, cur, g) {
  const nM = g.months.length, nS = g.subjects.length;
  let endRow = 2;
  while (endRow < cur.values.length && (cellAt_(cur, endRow, 0).trim() || cellAt_(cur, endRow, 1).trim())) endRow += 2;
  let nOld = 0;
  while (cellAt_(cur, 1, 2 + nOld).trim()) nOld++;
  let r1 = Math.max(endRow, 2 + 2 * nS), c1 = Math.max(2 + nOld, 2 + nM);
  for (let k = 0; k < 3; k++) cur.merges.forEach(function (m) {
    if (m.r0 < r1 && m.c0 < c1) { r1 = Math.max(r1, m.r1); c1 = Math.max(c1, m.c1); }
  });
  if (sheet.getMaxRows() < r1) sheet.insertRowsAfter(sheet.getMaxRows(), r1 - sheet.getMaxRows());
  if (sheet.getMaxColumns() < c1) sheet.insertColumnsAfter(sheet.getMaxColumns(), c1 - sheet.getMaxColumns());

  const grid = [];
  for (let r = 0; r < r1; r++) { const row = []; for (let c = 0; c < c1; c++) row.push(''); grid.push(row); }
  grid[0][0] = g.title;
  grid[1][0] = cellAt_(cur, 1, 0).trim() || 'Focus';
  grid[1][1] = cellAt_(cur, 1, 1).trim() || 'Child';
  g.months.forEach(function (m, j) { grid[1][2 + j] = String(m); });
  const merges = [[0, 1, 0, Math.max(2, 2 + nM)]];
  g.subjects.forEach(function (s, i) {
    const r = 2 + 2 * i;
    grid[r][0] = s.name; grid[r][1] = String(g.names.e || ''); grid[r + 1][1] = String(g.names.w || '');
    merges.push([r, 2, 0, 1]);
    s.cells.forEach(function (x, j) {
      const c = 2 + j;
      grid[r][c] = x.e.join('\n');
      if (sameLines_(x.e, x.w)) merges.push([r, 2, c, 1]);
      else grid[r + 1][c] = x.w.join('\n');
    });
  });

  const all = sheet.getRange(1, 1, r1, c1);
  all.breakApart();
  all.setRichTextValues(grid.map(function (row) { return row.map(rt_); }));
  merges.forEach(function (m) { sheet.getRange(m[0] + 1, m[2] + 1, m[1], m[3]).merge(); });
}

/* ---------- helpers ---------- */

function digest_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ((b + 256) % 256).toString(16).padStart(2, '0'); }).join('');
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
