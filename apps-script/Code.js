/**
 * ARP dashboard exporter.
 *
 * Runs inside the Workspace account that can see the "UP SSD Data" Drive folder.
 * For the programme districts it copies each monthly export, removes personal
 * data, and commits a gzipped CSV to the dashboard's GitHub repo, where a
 * GitHub Action rebuilds the dashboard data. Raw files never leave Workspace.
 *
 * One-time setup (Project Settings > Script properties):
 *   GITHUB_TOKEN  fine-grained token: this repo only, Contents read/write
 * Then run setup() once from the editor to create the nightly trigger.
 *
 * Useful functions to run by hand: runExport(), status(), resetState().
 */

const CONFIG = {
  SOURCE_FOLDER_ID: '1o3ClaPV8Sk8Ie2R3tlha8zn5HJr1VKHr', // UP SSD Data
  GITHUB_REPO: 'AdiChandrashekar/arp-ssp-dashboard',
  GITHUB_BRANCH: 'main',
  EXPORT_DIR: 'data/exports',
  // File names (without .xlsx) of the districts in the NIPUN SSP Adoption tracker.
  DISTRICTS: ['AGRA', 'ALIGARH', 'BASTI', 'GHAZIABAD', 'GHAZIPUR', 'GORAKHPUR', 'JHANSI', 'KANPUR_NAGAR', 'MORADABAD', 'SITAPUR'],
  // Stop starting new files after this long; Apps Script kills a run at 6 minutes.
  TIME_BUDGET_MS: 4.5 * 60 * 1000,
  // Blank teacher names too (column 149). Off by default; the dashboard shows them.
  REDACT_TEACHER_NAMES: false,
}

// Each export layout: its column count, and the columns with personal data,
// with the start of the header each must have. A file must match one layout
// exactly or it is skipped, never exported unredacted.
const LAYOUTS = [
  {
    // Jan 2025 - Sep 2026: separate FLN Maths, FLN Hindi and Grades 4-8 sections.
    name: 'v1',
    columns: 208,
    mentorMobile: [8, 'Mobile No'], // replaced by a salted hash: the dashboard's mentor ID
    teacherName: [149, 'शिक्षक का नाम'],
    redact: [
      [53, 'यदि हाँ, तो किन्हीं 5 बच्चों'], // five students' names (FLN Maths)
      [56, '5 random students'],
      [59, 'ऐसे दो मुख्य सुधार के क्षेत्र'], // free-text remarks
      [60, 'आज HM एवं सभी शिक्षकों'],
      [81, 'शिक्षक बच्चों के साथ क्या कार्य कर रहे हैं'],
      [107, 'शिक्षक बच्चों के साथ क्या कार्य कर रहे हैं'],
      [128, 'शिक्षक द्वारा बच्चों के साथ क्या कार्य किया जा रहा है'],
      [140, 'यदि हाँ, तो किन्हीं 5 बच्चों'], // five students' names (FLN Hindi)
      [144, '5 random students'],
      [147, 'ऐसे दो मुख्य सुधार के क्षेत्र'],
      [148, 'आज HM एवं सभी शिक्षकों'],
      [150, 'शिक्षक का मानव संपदा कोड'], // teacher HRMS code
      [152, 'शिक्षक का मोबाइल नंबर'], // teacher mobile
      [175, 'पिछले विज़िट के दौरान दिए गए सुझावों'],
    ],
  },
  {
    // Oct 2026 onwards: one 98-column form for every grade and subject.
    name: 'v2',
    columns: 98,
    mentorMobile: [8, 'Mobile No'],
    teacherName: [16, 'शिक्षक का नाम'],
    redact: [
      [15, 'विवरण भरें'], // "other subject" details
      [17, 'शिक्षक का मानव संपदा कोड'], // teacher HRMS code
      [19, 'शिक्षक का मोबाइल नंबर'], // teacher mobile
      [25, 'विवरण भरें'], // free-text details and remarks from here on
      [26, 'पिछले विजिट के दौरान दिए गए सुझावों'],
      [28, 'विवरण भरें'],
      [30, 'विवरण भरें'],
      [41, 'विवरण भरें'],
      [51, 'कृपया बताइए कि कौन-सी शिक्षण सामग्री'],
      [66, 'कृपया शिक्षक को बताई गई'],
      [67, 'कृपया ऐसे दो मुख्य सुधार के क्षेत्र'],
      [69, 'आज HM एवं सभी शिक्षकों'],
      [70, 'इस विद्यालय के ग्रेड competency'],
      [71, 'इस अवरोध के समाधान'],
      [72, 'क्या शिक्षक द्वारा ऐसी कोई उत्कृष्ट'],
      [75, 'कायाकल्प के 19 आधारभूत'],
      [82, 'विवरण भरें'],
      [86, 'विवरण भरें'],
      [96, 'कृपया स्पष्ट करे'],
    ],
  },
]
const UDISE_COL = 5
// Bump when the export logic changes: files exported by an older version are re-exported.
const EXPORT_VERSION = 2
// Bump when a change could fix files that were skipped (e.g. support for a new layout):
// skipped files are retried once under the new value. Already-exported files are left alone.
const SKIP_VERSION = 3

// ---------------------------------------------------------------- entry points

/** Create the nightly trigger and the salt. Run once. */
function setup() {
  const props = PropertiesService.getScriptProperties()
  if (!props.getProperty('HASH_SALT')) props.setProperty('HASH_SALT', Utilities.getUuid())
  if (!props.getProperty('GITHUB_TOKEN')) throw new Error('Add GITHUB_TOKEN under Project Settings > Script properties first.')
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'runExport')
    .forEach((t) => ScriptApp.deleteTrigger(t))
  props.deleteProperty('CONTINUATION_TRIGGER')
  ScriptApp.newTrigger('runExport').timeBased().everyDays(1).atHour(2).inTimezone('Asia/Kolkata').create()
  console.log('Nightly trigger created. Starting the first export now.')
  runExport()
}

/** Export every new or changed district file, as many as fit in one run. */
function runExport() {
  const lock = LockService.getScriptLock()
  if (!lock.tryLock(1000)) return console.log('Another export is running.')
  const started = Date.now()
  try {
    const todo = findChangedFiles_()
    console.log(`${todo.length} file(s) to export`)
    const done = []
    const entries = []
    const newlySkipped = []
    let attempted = 0
    for (const item of todo) {
      if (Date.now() - started > CONFIG.TIME_BUDGET_MS) break
      attempted++
      let gz
      try {
        gz = exportFile_(item.file)
      } catch (e) {
        console.error(`skipped ${item.month}/${item.district}: ${e.message}`)
        // A problem with the file itself: don't retry until the file changes (or SKIP_VERSION
        // is bumped, or resetState()). status() lists these and the owner gets an email.
        PropertiesService.getScriptProperties().setProperty(
          `x_${item.file.getId()}`,
          JSON.stringify({ v: SKIP_VERSION, t: item.file.getLastUpdated().getTime(), what: `${item.month}/${item.district}`, why: e.message.slice(0, 300) }),
        )
        newlySkipped.push(`${item.month}/${item.district}: ${e.message.slice(0, 300)}`)
        continue
      }
      // A GitHub error (expired token, outage) is not the file's fault: let it end the run,
      // so every file is tried again the next night.
      const blobSha = github_('post', '/git/blobs', { content: Utilities.base64Encode(gz.getBytes()), encoding: 'base64' }).sha
      entries.push({ path: `${CONFIG.EXPORT_DIR}/${item.month}/${item.district}.csv.gz`, mode: '100644', type: 'blob', sha: blobSha })
      done.push(item)
      console.log(`exported ${item.month}/${item.district}`)
    }
    if (newlySkipped.length) notifySkipped_(newlySkipped)
    if (entries.length) {
      commit_(entries, `Data export: ${entries.length} file(s) (${done.map((d) => `${d.month}/${d.district}`).slice(0, 6).join(', ')}${done.length > 6 ? ', …' : ''})`)
      const props = PropertiesService.getScriptProperties()
      done.forEach((d) => props.setProperty(`f_${d.file.getId()}`, `${EXPORT_VERSION}:${d.file.getLastUpdated().getTime()}`))
    }
    const left = todo.length - attempted
    const skipped = attempted - done.length
    PropertiesService.getScriptProperties().setProperty(
      'LAST_RUN',
      JSON.stringify({ at: new Date().toISOString(), exported: done.length, skipped, remaining: left }),
    )
    // Backfill: keep going in a fresh run rather than hitting the 6-minute limit.
    clearContinuation_()
    if (left > 0 && attempted > 0) {
      const t = ScriptApp.newTrigger('runExport').timeBased().after(60 * 1000).create()
      PropertiesService.getScriptProperties().setProperty('CONTINUATION_TRIGGER', t.getUniqueId())
    }
    console.log(`done: ${done.length} exported, ${skipped} skipped, ${left} remaining`)
  } finally {
    lock.releaseLock()
  }
}

/** What has been exported, and what's still waiting. */
function status() {
  const props = PropertiesService.getScriptProperties()
  console.log('Last run:', props.getProperty('LAST_RUN'))
  const todo = findChangedFiles_()
  console.log(`${todo.length} file(s) waiting:`, todo.map((t) => `${t.month}/${t.district}`).join(', '))
  const failed = Object.entries(props.getProperties()).filter(([k]) => k.startsWith('x_'))
  console.log(`${failed.length} file(s) skipped - retried only when the file changes, or after resetState():`)
  failed.forEach(([, v]) => {
    const f = JSON.parse(v)
    console.log(`  ${f.what}: ${f.why}`)
  })
}

/** Forget what was exported, so the next run re-exports everything. */
function resetState() {
  const props = PropertiesService.getScriptProperties()
  Object.keys(props.getProperties())
    .filter((k) => k.startsWith('f_') || k.startsWith('x_'))
    .forEach((k) => props.deleteProperty(k))
  console.log('Export state cleared.')
}

// ---------------------------------------------------------------- Drive

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }

/** "Aug 2026", "Sept 2025", "July 2026", "April 2025" -> "2026-08" (null if not a month folder). */
function monthKey_(folderName) {
  const m = folderName.trim().toLowerCase().match(/^([a-z]+)\.?\s+(\d{4})$/)
  if (!m || !MONTHS[m[1].slice(0, 3)]) return null
  return `${m[2]}-${String(MONTHS[m[1].slice(0, 3)]).padStart(2, '0')}`
}

function findChangedFiles_() {
  const props = PropertiesService.getScriptProperties()
  const wanted = new Set(CONFIG.DISTRICTS)
  const out = []
  const years = DriveApp.getFolderById(CONFIG.SOURCE_FOLDER_ID).getFolders()
  while (years.hasNext()) {
    const months = years.next().getFolders()
    while (months.hasNext()) {
      const folder = months.next()
      const month = monthKey_(folder.getName())
      if (!month) continue
      const files = folder.getFiles()
      while (files.hasNext()) {
        const file = files.next()
        const district = file.getName().replace(/\.xlsx$/i, '').trim().toUpperCase()
        if (!wanted.has(district)) continue
        const updated = file.getLastUpdated().getTime()
        // "version:lastUpdated"; entries from an older export version (or without one) are redone
        const [ver, when] = (props.getProperty(`f_${file.getId()}`) || '').split(':')
        if (when && Number(ver) === EXPORT_VERSION && Number(when) >= updated) continue
        const failed = props.getProperty(`x_${file.getId()}`)
        if (failed && JSON.parse(failed).v === SKIP_VERSION && JSON.parse(failed).t >= updated) continue
        out.push({ file, month, district })
      }
    }
  }
  return out.sort((a, b) => (a.month + a.district).localeCompare(b.month + b.district))
}

/** Copy an .xlsx as a temporary Sheet, redact it, and return a gzipped CSV blob. */
function exportFile_(file) {
  const tmp = Drive.Files.copy(
    { name: `tmp-export-${file.getName()}`, mimeType: MimeType.GOOGLE_SHEETS, parents: [tempFolderId_()] },
    file.getId(),
    { supportsAllDrives: true },
  )
  try {
    const values = SpreadsheetApp.openById(tmp.id).getSheets()[0].getDataRange().getDisplayValues()
    const rows = redact_(values, file.getName())
    // Redaction must never remove what the dashboard needs.
    const withUdise = rows.slice(1).filter((r) => String(r[UDISE_COL]).trim()).length
    if (withUdise < 0.95 * (rows.length - 1)) throw new Error(`${file.getName()}: UDISE column empty after redaction - not exporting`)
    const csv = rows.map((r) => r.map(csvCell_).join(',')).join('\n')
    return Utilities.gzip(Utilities.newBlob(csv, 'text/csv', 'export.csv'))
  } finally {
    DriveApp.getFileById(tmp.id).setTrashed(true)
  }
}

function tempFolderId_() {
  const props = PropertiesService.getScriptProperties()
  let id = props.getProperty('TEMP_FOLDER_ID')
  if (id) {
    try {
      DriveApp.getFolderById(id)
      return id
    } catch (e) {
      // folder was deleted; make a new one
    }
  }
  id = DriveApp.createFolder('ARP dashboard - export temp (safe to ignore)').getId()
  props.setProperty('TEMP_FOLDER_ID', id)
  return id
}

// ---------------------------------------------------------------- redaction

function norm_(s) {
  return String(s).normalize('NFC').replace(/\s+/g, ' ').trim()
}

/** Some exports (the 2025 backfill) have placeholder headers "col_0" ... "col_207". */
function isPlaceholderHeader_(header) {
  return header.length >= LAYOUTS[0].columns && header.slice(0, LAYOUTS[0].columns).every((h, i) => h === `col_${i}`)
}

/**
 * With placeholder headers the column names can't be checked, so check the data:
 * the columns the dashboard relies on, and the ones redacted, must hold what we expect.
 */
function validateByContent_(values, name) {
  const rows = values.slice(1, 301)
  const share = (col, test) => {
    const vals = rows.map((r) => String(r[col] ?? '').trim()).filter(Boolean)
    return vals.length ? vals.filter(test).length / vals.length : 0
  }
  const checks = [
    ['date (col 10)', share(10, (v) => /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(v)) >= 0.95],
    ['UDISE (col 5)', share(UDISE_COL, (v) => /^0?9\d{9}$/.test(v)) >= 0.95],
    ['grade (col 13)', share(13, (v) => v.startsWith('कक्षा')) >= 0.9],
    ['designation (col 9)', share(9, (v) => /ARP|S\s*R\s*G|DIET|Mentor/i.test(v)) >= 0.9],
    ['mentor mobile (col 8)', share(8, (v) => /^[6-9]\d{9}$/.test(v)) >= 0.9],
    ['teacher name (col 149)', share(149, (v) => !/^\d+$/.test(v)) >= 0.9],
    ['teacher HRMS code (col 150)', share(150, (v) => /^\d+$/.test(v)) >= 0.8],
    ['teacher mobile (col 152)', share(152, (v) => /^\d{10}$/.test(v)) >= 0.8],
  ]
  const failed = checks.filter(([, ok]) => !ok).map(([what]) => what)
  if (failed.length) throw new Error(`${name}: placeholder headers and unexpected data in ${failed.join(', ')} - not exporting`)
}

/**
 * Columns (other than the mentor mobile) whose values are mostly 10-digit mobile numbers.
 * UDISE codes are skipped: UP codes start "09", and when the leading zero is lost
 * ("9150202302") they look exactly like a mobile number.
 */
function phoneLikeColumns_(values, layout) {
  const rows = values.slice(1, 301)
  const out = []
  for (let c = 0; c < layout.columns; c++) {
    if (c === layout.mentorMobile[0] || c === UDISE_COL) continue
    const vals = rows.map((r) => String(r[c] ?? '').trim()).filter(Boolean)
    if (vals.length >= 5 && vals.filter((v) => /^[6-9]\d{9}$/.test(v)).length / vals.length >= 0.5) out.push(c)
  }
  return out
}

function checksFor_(layout) {
  return [...layout.redact, layout.mentorMobile, ...(CONFIG.REDACT_TEACHER_NAMES ? [layout.teacherName] : [])]
}

/** The layout whose column count and checked headers this file matches, or an error saying why none does. */
function detectLayout_(header, name) {
  if (isPlaceholderHeader_(header)) return LAYOUTS[0]
  const reasons = []
  for (const layout of LAYOUTS) {
    // v1 files sometimes carry trailing empty columns; v2 must match exactly.
    const sizeOk = layout === LAYOUTS[0] ? header.length >= layout.columns : header.length === layout.columns
    if (!sizeOk) {
      reasons.push(`${layout.name}: ${header.length} columns, expected ${layout.columns}`)
      continue
    }
    const bad = checksFor_(layout).find(([col, prefix]) => !String(header[col] ?? '').startsWith(norm_(prefix)))
    if (!bad) return layout
    reasons.push(`${layout.name}: column ${bad[0]} is "${String(header[bad[0]] ?? '').slice(0, 50)}", expected "${bad[1]}"`)
  }
  throw new Error(`${name}: layout changed, not exporting (${reasons.join('; ')})`)
}

function redact_(values, name) {
  if (!values.length) throw new Error('empty sheet')
  const header = values[0].map(norm_)
  const layout = detectLayout_(header, name)
  if (isPlaceholderHeader_(header)) validateByContent_(values, name)
  const checks = checksFor_(layout)
  const mobileCol = layout.mentorMobile[0]
  const blank = new Set(checks.map(([c]) => c).filter((c) => c !== mobileCol))
  // Belt and braces: any other column that is named, or looks like, a phone number or HRMS code.
  header.slice(0, layout.columns).forEach((h, c) => {
    if (c !== mobileCol && (/mobile|phone/i.test(h) || h.includes('मोबाइल') || h.includes('मानव संपदा'))) blank.add(c)
  })
  phoneLikeColumns_(values, layout).forEach((c) => blank.add(c))
  const salt = PropertiesService.getScriptProperties().getProperty('HASH_SALT')
  if (!salt) throw new Error('HASH_SALT missing - run setup()')
  return values.map((row, i) => {
    if (i === 0) return row.slice(0, layout.columns)
    const out = row.slice(0, layout.columns)
    blank.forEach((c) => (out[c] = ''))
    const mob = String(out[mobileCol]).trim()
    out[mobileCol] = mob ? pseudonym_(mob, salt) : ''
    return out
  })
}

/** Email the script owner when files are skipped, so a changed layout doesn't go unnoticed. */
function notifySkipped_(lines) {
  try {
    MailApp.sendEmail(
      Session.getEffectiveUser().getEmail(),
      `ARP dashboard exporter: ${lines.length} file(s) skipped`,
      `These files were not exported and won't be retried until they change on Drive:\n\n${lines.join('\n')}\n\n` +
        'If the source layout changed, the exporter (apps-script/Code.js) and etl/build.py need updating. ' +
        'Run status() in the script editor for the full list.',
    )
  } catch (e) {
    console.error(`could not send the skipped-files email: ${e.message}`)
  }
}

/** Stable, non-reversible mentor ID from a mobile number. */
function pseudonym_(mobile, salt) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, `${salt}:${mobile}`, Utilities.Charset.UTF_8)
  return 'm' + digest.slice(0, 6).map((b) => ((b + 256) % 256).toString(16).padStart(2, '0')).join('')
}

function csvCell_(v) {
  const s = v == null ? '' : String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

// ---------------------------------------------------------------- GitHub

function github_(method, path, body) {
  const token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN')
  if (!token) throw new Error('GITHUB_TOKEN script property is not set')
  const res = UrlFetchApp.fetch(`https://api.github.com/repos/${CONFIG.GITHUB_REPO}${path}`, {
    method,
    contentType: 'application/json',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    payload: body ? JSON.stringify(body) : undefined,
    muteHttpExceptions: true,
  })
  const code = res.getResponseCode()
  if (code >= 300) throw new Error(`GitHub ${method.toUpperCase()} ${path} -> ${code}: ${res.getContentText().slice(0, 300)}`)
  return JSON.parse(res.getContentText())
}

/** One commit containing every file exported in this run. */
function commit_(entries, message) {
  const ref = `/git/ref/heads/${CONFIG.GITHUB_BRANCH}`
  const head = github_('get', ref).object.sha
  const baseTree = github_('get', `/git/commits/${head}`).tree.sha
  const tree = github_('post', '/git/trees', { base_tree: baseTree, tree: entries }).sha
  const commit = github_('post', '/git/commits', { message, tree, parents: [head] }).sha
  github_('patch', `/git/refs/heads/${CONFIG.GITHUB_BRANCH}`, { sha: commit })
  console.log(`committed ${entries.length} file(s): ${commit.slice(0, 7)}`)
}

function clearContinuation_() {
  const props = PropertiesService.getScriptProperties()
  const id = props.getProperty('CONTINUATION_TRIGGER')
  if (!id) return
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getUniqueId() === id)
    .forEach((t) => ScriptApp.deleteTrigger(t))
  props.deleteProperty('CONTINUATION_TRIGGER')
}
