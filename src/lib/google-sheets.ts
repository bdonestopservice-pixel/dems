import { google } from 'googleapis'
import { after } from 'next/server'
import type { Employee } from '@/types'
import {
  withGoogleSheetsSyncLock,
  getSheetLockKey,
  GOOGLE_SHEETS_EMPLOYEES_LOCK_KEY,
} from '@/lib/google-sheets-lock'

/**
 * หัวคอลัมน์มาตรฐานสำหรับ Google Sheets แท็บ MasterDEMS (A ถึง Y รวม 25 คอลัมน์)
 * อ้างอิงรูปแบบและการเรียงลำดับจากแท็บ Master_ข้อมูลพนักงาน_ค่าจ้าง
 */
export const GOOGLE_SHEET_EMPLOYEE_HEADERS = [
  'Timestamp',                                   // A
  'รหัสพนักงาน',                                  // B
  'วันที่เริ่มงาน (ค.ศ.)',                         // C
  'คำนำหน้า',                                    // D
  'ชื่อ',                                         // E
  'นามสกุล',                                     // F
  'เพศ(ชาย,หญิง)',                                // G
  'Name',                                        // H
  'Surname',                                     // I
  'เลขบัตรประชาชน',                              // J
  'เบอร์ติดต่อ (081xxxxxxx)',                     // K
  'วันเดือนปีเกิด (พ.ศ. ตัวอย่าง 24/12/2540)',     // L
  'เลขที่',                                       // M
  'หมู่',                                         // N
  'ตรอก',                                        // O
  'ซอย',                                         // P
  'ตำบล',                                        // Q
  'อำเภอ',                                       // R
  'ถนน',                                         // S
  'จังหวัด',                                      // T
  'ที่อยู่ตามบัตรประชาชน',                         // U
  'ธนาคาร',                                      // V
  'เลขที่บัญชี',                                  // W
  'ชื่อ-นามสกุล(รวม)',                            // X
  'คลัง',                                        // Y
]

export const DEFAULT_SHEET_TITLE = 'MasterDEMS'
export const GOOGLE_SHEETS_MAX_CELLS_LIMIT = 10_000_000
const GOOGLE_SHEETS_CELL_WARNING_RATIO = 0.70

const cachedSheetTitles = new Map<string, string>()
const headersEnsuredSet = new Set<string>()

export interface SheetTarget {
  spreadsheetId: string
  tabName?: string
  label: string
}

export interface SheetEmployeeIndex {
  poIdToRow: Map<string, number>
  idCardToRow: Map<string, number>
  rowMeta: Map<number, { timestamp: string; poId: string }>
  lastRowNumber: number
  uniqueIdCount: number
}

export interface SpreadsheetHealth {
  sheetTitle: string
  sheetRowCount: number
  sheetColumnCount: number
  totalSpreadsheetCells: number
  maxCellsLimit: number
  percentOfLimit: number
  nearLimitWarning: boolean
}

/**
 * จำนวนชีตสูงสุดที่อนุญาตให้ซิงค์พร้อมกันในคราวเดียว (กันชน Rate Limit ของ Google API และคุมเวลาไม่ให้เกิน Vercel Timeout)
 */
export const GOOGLE_SHEETS_PARALLEL_CONCURRENCY = 4

/**
 * โหมดการซิงค์ Google Sheets:
 * - 'realtime': ซิงค์ทันทีผ่าน Webhook (ทางเดียว ไม่ยิงซ้อนจากหน้าเว็บเมื่อตั้ง SUPABASE_WEBHOOK_SECRET) + Cron ทุก 5 นาที
 * - 'batch': พักการยิงสดรายคน แล้วให้ Cron (/api/cron/sync-sheets ทุก 5 นาที) รวบซิงค์เป็นชุดแบบ Parallel
 * ค่าเริ่มต้น: ใช้ 'batch' อัตโนมัติเมื่อมีตั้งแต่ 5 ชีตขึ้นไป, และใช้ 'realtime' เมื่อมี 1–4 ชีต
 */
export function getEffectiveSheetSyncMode(targetCount?: number): 'realtime' | 'batch' {
  const explicit = process.env.GOOGLE_SHEETS_SYNC_MODE?.trim().toLowerCase()
  if (explicit === 'batch' || explicit === 'cron') return 'batch'
  if (explicit === 'realtime' || explicit === 'live') return 'realtime'
  const count = targetCount ?? getConfiguredSheetTargets().length
  return count >= 5 ? 'batch' : 'realtime'
}

/**
 * รันงานแบบขนานโดยจำกัดจำนวนพร้อมกัน (Worker Pool) เพื่อความเร็วและปลอดภัยต่อ Rate Limit
 */
export async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  const limit = Math.max(1, Math.min(concurrency, items.length || 1))
  let nextIndex = 0

  async function runWorker() {
    while (true) {
      const idx = nextIndex++
      if (idx >= items.length) break
      results[idx] = await worker(items[idx], idx)
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}

export interface SheetSyncTargetResult {
  label: string
  spreadsheetId: string
  updated: number
  appended: number
  skipped: number
  busy?: boolean
  error?: string
}

export interface ReconcileResult {
  updated: number
  appended: number
  skipped: number
  busy?: boolean
  sheetIndex: SheetEmployeeIndex | null
  sheetResults?: SheetSyncTargetResult[]
}

function isRetryableGoogleError(err: any): boolean {
  const status = Number(err?.code || err?.status || err?.response?.status || 0)
  if ([429, 500, 502, 503, 504].includes(status)) return true
  const msg = String(err?.message || '').toLowerCase()
  return (
    msg.includes('rate limit') ||
    msg.includes('quota exceeded') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('socket hang up')
  )
}

/**
 * ห่อคำสั่งเรียก Google Sheets API ด้วย Exponential Backoff Retry (กัน 429 Rate Limit / 503 ชั่วคราว)
 */
export async function withGoogleApiRetry<T>(
  fn: () => Promise<T>,
  label = 'Google Sheets API',
  maxRetries = 3
): Promise<T> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      if (attempt === maxRetries || !isRetryableGoogleError(err)) {
        throw err
      }
      const baseDelay = 600 * Math.pow(2, attempt) // 600ms, 1200ms, 2400ms
      const jitter = Math.floor(Math.random() * 400)
      console.warn(
        `[${label}] Retryable Google API error (attempt ${attempt + 1}/${maxRetries}), retrying in ${baseDelay + jitter}ms...`
      )
      await new Promise((r) => setTimeout(r, baseDelay + jitter))
    }
  }
  throw lastErr
}

/**
 * ครอบชื่อแท็บด้วยเครื่องหมายคำพูดเดี่ยวเพื่อรองรับชื่อแท็บที่มีช่องว่างหรืออักขระพิเศษ
 */
function escapeSheetTitle(title: string): string {
  const cleanTitle = title.replace(/^'+|'+$/g, '')
  return `'${cleanTitle.replace(/'/g, "''")}'`
}

/**
 * แปลง ISO Timestamp เป็นรูปแบบเดียวกับ Master_ข้อมูลพนักงาน_ค่าจ้าง
 * เช่น "24/11/2026, 13:25:09" (เวลาไทย Asia/Bangkok)
 */
export function formatSheetTimestamp(isoStr?: string | null): string {
  const date = isoStr ? new Date(isoStr) : new Date()
  if (isNaN(date.getTime())) return isoStr || ''

  // แปลงเป็นเวลาประเทศไทย (UTC+7)
  const bkk = new Date(date.getTime() + 7 * 60 * 60 * 1000)
  const d = bkk.getUTCDate()
  const m = bkk.getUTCMonth() + 1
  const y = bkk.getUTCFullYear()
  const hh = bkk.getUTCHours()
  const mm = String(bkk.getUTCMinutes()).padStart(2, '0')
  const ss = String(bkk.getUTCSeconds()).padStart(2, '0')
  return `'${d}/${m}/${y}, ${hh}:${mm}:${ss}`
}

/**
 * แปลงวันที่เริ่มงานเป็นรูปแบบ D/M/YYYY (ค.ศ.) เช่น "1/10/2025"
 */
function formatStartDateAD(dateStr?: string | null): string {
  if (!dateStr) return ''
  const clean = dateStr.includes('T') ? dateStr.split('T')[0] : dateStr.trim()
  const parts = clean.split(/[-/]/)
  if (parts.length === 3) {
    let year: number
    let month: number
    let day: number
    if (parts[0].length === 4 || parseInt(parts[0], 10) > 1900) {
      year = parseInt(parts[0], 10)
      month = parseInt(parts[1], 10)
      day = parseInt(parts[2], 10)
    } else {
      day = parseInt(parts[0], 10)
      month = parseInt(parts[1], 10)
      year = parseInt(parts[2], 10)
    }
    if (!isNaN(year) && !isNaN(month) && !isNaN(day)) {
      if (year > 2400) year -= 543
      return `${day}/${month}/${year}`
    }
  }
  return clean
}

/**
 * แปลงวันเดือนปีเกิดเป็นรูปแบบ DD/MM/YYYY (พ.ศ.) เช่น "24/12/2540"
 * ใส่ ' นำหน้าเพื่อป้องกัน Google Sheets แปลงปี พ.ศ. หรือตัดเลข 0 นำหน้า
 */
function formatDobBE(dateStr?: string | null): string {
  if (!dateStr) return ''
  const clean = dateStr.includes('T') ? dateStr.split('T')[0] : dateStr.trim()
  const parts = clean.split(/[-/]/)
  if (parts.length === 3) {
    let year: number
    let month: number
    let day: number
    if (parts[0].length === 4 || parseInt(parts[0], 10) > 1900) {
      year = parseInt(parts[0], 10)
      month = parseInt(parts[1], 10)
      day = parseInt(parts[2], 10)
    } else {
      day = parseInt(parts[0], 10)
      month = parseInt(parts[1], 10)
      year = parseInt(parts[2], 10)
    }
    if (!isNaN(year) && !isNaN(month) && !isNaN(day)) {
      if (year < 2400) year += 543
      const dd = String(day).padStart(2, '0')
      const mm = String(month).padStart(2, '0')
      return `'${dd}/${mm}/${year}`
    }
  }
  return `'${clean}`
}

/**
 * แปลงชื่อธนาคารให้มีรหัสธนาคารนำหน้าเหมือน Master_ข้อมูลพนักงาน_ค่าจ้าง
 * เช่น "004 กสิกรไทย", "014 ไทยพาณิชย์"
 */
function formatBankDisplay(bankCode?: string | null, bankName?: string | null): string {
  const code = bankCode?.trim() || ''
  const name = bankName?.trim() || ''
  if (code && name) {
    return name.startsWith(code) ? name : `${code} ${name}`
  }
  return name || code
}

/**
 * คืนรายการ Google Sheet ปลายทางทั้งหมดที่ตั้งค่าไว้
 * รองรับชีตหลัก (GOOGLE_SHEET_ID) และชีตเสริมไม่จำกัด (GOOGLE_SHEET_ID_2, GOOGLE_SHEET_ID_3, ..., GOOGLE_SHEET_ID_10)
 */
export function getConfiguredSheetTargets(): SheetTarget[] {
  const targets: SheetTarget[] = []
  const seen = new Set<string>()
  const defaultTab = process.env.GOOGLE_SHEET_TAB_NAME?.trim() || DEFAULT_SHEET_TITLE

  const primaryId = process.env.GOOGLE_SHEET_ID?.trim()
  if (primaryId) {
    seen.add(primaryId)
    targets.push({
      spreadsheetId: primaryId,
      tabName: defaultTab,
      label: 'primary',
    })
  }

  for (let i = 2; i <= 10; i++) {
    const id = process.env[`GOOGLE_SHEET_ID_${i}`]?.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    targets.push({
      spreadsheetId: id,
      tabName: process.env[`GOOGLE_SHEET_TAB_NAME_${i}`]?.trim() || defaultTab,
      label: i === 2 ? 'secondary' : `sheet_${i}`,
    })
  }

  return targets
}

/**
 * สร้าง Google Sheets API Client โดยใช้ Service Account
 */
export function getSheetsClient() {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL
  let key = process.env.GOOGLE_PRIVATE_KEY
  const targets = getConfiguredSheetTargets()
  const spreadsheetId = targets[0]?.spreadsheetId

  if (!email || !key || !spreadsheetId) {
    return null
  }

  // แปลง escaped newlines เป็น newline จริง
  if (key.startsWith('"') && key.endsWith('"')) {
    key = key.slice(1, -1)
  }
  key = key.replace(/\\n/g, '\n')

  const auth = new google.auth.JWT({
    email,
    key,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  })

  const sheets = google.sheets({ version: 'v4', auth })
  return { sheets, spreadsheetId, targets }
}

/**
 * ค้นหาชื่อแท็บ (Tab Title) โดยอัตโนมัติ พร้อม Smart Match และ In-Memory Cache แยกตามไฟล์
 */
export async function resolveSheetTitle(
  sheets: any,
  spreadsheetId: string,
  requestedTitle?: string
): Promise<string> {
  const target = (requestedTitle || process.env.GOOGLE_SHEET_TAB_NAME || DEFAULT_SHEET_TITLE).trim()
  const cacheKey = `${spreadsheetId}::${target.toLowerCase()}`
  const cached = cachedSheetTitles.get(cacheKey)
  if (cached) return cached

  try {
    const meta: any = await withGoogleApiRetry(
      () =>
        sheets.spreadsheets.get({
          spreadsheetId,
          fields: 'sheets.properties.title',
        }),
      'resolveSheetTitle'
    )
    const allSheets: any[] = meta.data.sheets || []

    // ตรวจหาแท็บที่ตรงกับ target (แบบไม่สนเว้นวรรคหน้าหลังและพิมพ์เล็กใหญ่)
    const matched = allSheets.find(
      (s: any) => s.properties?.title?.trim().toLowerCase() === target.toLowerCase()
    )
    if (matched?.properties?.title) {
      cachedSheetTitles.set(cacheKey, matched.properties.title)
      return matched.properties.title
    }

    const firstTitle = allSheets[0]?.properties?.title
    if (firstTitle) {
      cachedSheetTitles.set(cacheKey, firstTitle)
      return firstTitle
    }
  } catch (err) {
    console.warn('Could not query spreadsheet sheet title, using fallback:', err)
  }

  cachedSheetTitles.set(cacheKey, target)
  return target
}

/**
 * ตรวจสอบสุขภาพความจุเซลล์ของไฟล์ Google Sheet เทียบกับขีดจำกัดสูงสุด 10,000,000 เซลล์ของ Google
 */
export async function getSpreadsheetHealth(
  sheets: any,
  spreadsheetId: string,
  sheetTitle: string
): Promise<SpreadsheetHealth | null> {
  try {
    const meta: any = await withGoogleApiRetry(
      () =>
        sheets.spreadsheets.get({
          spreadsheetId,
          fields: 'sheets.properties(sheetId,title,gridProperties)',
        }),
      'getSpreadsheetHealth'
    )
    const allSheets: any[] = meta.data.sheets || []
    let totalCells = 0
    let targetRows = 0
    let targetCols = 25

    for (const s of allSheets) {
      const r = Number(s.properties?.gridProperties?.rowCount || 0)
      const c = Number(s.properties?.gridProperties?.columnCount || 0)
      totalCells += r * c
      if (s.properties?.title === sheetTitle) {
        targetRows = r
        targetCols = c
      }
    }

    const ratio = totalCells / GOOGLE_SHEETS_MAX_CELLS_LIMIT
    const health: SpreadsheetHealth = {
      sheetTitle,
      sheetRowCount: targetRows,
      sheetColumnCount: targetCols,
      totalSpreadsheetCells: totalCells,
      maxCellsLimit: GOOGLE_SHEETS_MAX_CELLS_LIMIT,
      percentOfLimit: Math.round(ratio * 10000) / 100,
      nearLimitWarning: ratio >= GOOGLE_SHEETS_CELL_WARNING_RATIO,
    }

    if (health.nearLimitWarning) {
      console.warn(
        `[Google Sheets Capacity Warning] Spreadsheet using ${health.totalSpreadsheetCells.toLocaleString()} / ${GOOGLE_SHEETS_MAX_CELLS_LIMIT.toLocaleString()} cells (${health.percentOfLimit}%)`
      )
    }

    return health
  } catch (err) {
    console.warn('Google Sheets getSpreadsheetHealth warning:', err)
    return null
  }
}

/**
 * แปลง Employee Object เป็น Array แถวข้อมูลใน Google Sheet (25 คอลัมน์: A ถึง Y)
 */
export function employeeToRow(emp: Employee): (string | number | null)[] {
  // รวมที่อยู่ตามบัตรประชาชน
  const addressFull =
    emp.address_full ||
    [
      emp.address_no ? `เลขที่ ${emp.address_no}` : '',
      emp.address_moo ? `หมู่ ${emp.address_moo}` : '',
      emp.address_trok ? `ตรอก ${emp.address_trok}` : '',
      emp.address_soi ? `ซอย ${emp.address_soi}` : '',
      emp.address_road ? `ถนน ${emp.address_road}` : '',
      emp.address_tambon ? `ต.${emp.address_tambon}` : '',
      emp.address_amphoe ? `อ.${emp.address_amphoe}` : '',
      emp.address_province ? `จ.${emp.address_province}` : '',
      emp.address_zipcode || '',
    ]
      .filter(Boolean)
      .join(' ')

  const fullName = [emp.first_name?.trim(), emp.last_name?.trim()].filter(Boolean).join(' ')

  return [
    formatSheetTimestamp(emp.updated_at || emp.created_at), // A: Timestamp
    emp.po_id || '',                                        // B: รหัสพนักงาน
    formatStartDateAD(emp.start_date),                      // C: วันที่เริ่มงาน (ค.ศ.)
    emp.prefix || '',                                       // D: คำนำหน้า
    emp.first_name || '',                                   // E: ชื่อ
    emp.last_name || '',                                    // F: นามสกุล
    emp.gender || '',                                       // G: เพศ(ชาย,หญิง)
    emp.first_name_en || '',                                // H: Name
    emp.last_name_en || '',                                 // I: Surname
    emp.id_card ? `'${emp.id_card}` : '',                   // J: เลขบัตรประชาชน
    emp.phone ? `'${emp.phone}` : '',                       // K: เบอร์ติดต่อ (081xxxxxxx)
    formatDobBE(emp.dob),                                   // L: วันเดือนปีเกิด (พ.ศ. ตัวอย่าง 24/12/2540)
    emp.address_no ? `'${emp.address_no}` : '',             // M: เลขที่
    emp.address_moo ? `'${emp.address_moo}` : '',           // N: หมู่
    emp.address_trok || '',                                 // O: ตรอก
    emp.address_soi || '',                                  // P: ซอย
    emp.address_tambon || '',                               // Q: ตำบล
    emp.address_amphoe || '',                               // R: อำเภอ
    emp.address_road || '',                                 // S: ถนน
    emp.address_province || '',                             // T: จังหวัด
    addressFull,                                            // U: ที่อยู่ตามบัตรประชาชน
    formatBankDisplay(emp.bank_code, emp.bank_name),        // V: ธนาคาร
    emp.bank_account ? `'${emp.bank_account}` : '',         // W: เลขที่บัญชี
    fullName,                                               // X: ชื่อ-นามสกุล(รวม)
    emp.warehouse_name || emp.warehouse || '',              // Y: คลัง
  ]
}

/**
 * ตรวจสอบและสร้างหัวตาราง (Header) หาก Sheet ยังว่างเปล่า
 * รองรับทั้งกรณีหัวตารางอยู่แถว 1 หรือแถว 2 (เช่น แถว 1 เป็นแถบหัวข้อ Importrange และแถว 2 เป็นชื่อคอลัมน์)
 */
async function ensureHeaders(sheets: any, spreadsheetId: string, sheetTitle: string) {
  const key = `${spreadsheetId}::${sheetTitle}`
  if (headersEnsuredSet.has(key)) return
  try {
    const safeTitle = escapeSheetTitle(sheetTitle)
    const res: any = await withGoogleApiRetry(
      () =>
        sheets.spreadsheets.values.get({
          spreadsheetId,
          range: `${safeTitle}!A1:Y2`,
        }),
      'ensureHeaders:get'
    )

    const rows: string[][] = res.data.values || []
    const hasHeader = rows.some(
      (r) => r && (r[0]?.trim() === 'Timestamp' || r[1]?.trim() === 'รหัสพนักงาน')
    )
    if (!hasHeader && rows.length === 0) {
      await withGoogleApiRetry(
        () =>
          sheets.spreadsheets.values.update({
            spreadsheetId,
            range: `${safeTitle}!A1:Y1`,
            valueInputOption: 'USER_ENTERED',
            requestBody: {
              values: [GOOGLE_SHEET_EMPLOYEE_HEADERS],
            },
          }),
        'ensureHeaders:update'
      )
    }
    headersEnsuredSet.add(key)
  } catch (err) {
    console.warn('Google Sheets ensureHeaders warning:', err)
  }
}

/**
 * ขยายจำนวนแถวของแท็บอัตโนมัติอย่างประหยัดเซลล์ (+200 แถว) พร้อมเช็คเพดาน 10 ล้านเซลล์ของ Google
 */
async function ensureSheetCapacity(
  sheets: any,
  spreadsheetId: string,
  sheetTitle: string,
  neededRows: number
) {
  try {
    const meta: any = await withGoogleApiRetry(
      () =>
        sheets.spreadsheets.get({
          spreadsheetId,
          fields: 'sheets.properties(sheetId,title,gridProperties)',
        }),
      'ensureSheetCapacity:get'
    )
    const allSheets: any[] = meta.data.sheets || []
    const sheet = allSheets.find((s: any) => s.properties?.title === sheetTitle)
    const sheetId = sheet?.properties?.sheetId
    const currentRows = Number(sheet?.properties?.gridProperties?.rowCount || 0)
    const currentCols = Number(sheet?.properties?.gridProperties?.columnCount || 25)

    if (sheetId === undefined || currentRows >= neededRows) return

    // คำนวณเซลล์รวมทุกแท็บเพื่อกันไม่ให้เกิน 10,000,000 เซลล์ของ Google Sheets
    let otherTabsCells = 0
    for (const s of allSheets) {
      if (s.properties?.title === sheetTitle) continue
      const r = Number(s.properties?.gridProperties?.rowCount || 0)
      const c = Number(s.properties?.gridProperties?.columnCount || 0)
      otherTabsCells += r * c
    }

    const finalCols = Math.max(currentCols, 25)
    const targetRows = neededRows + 200
    const projectedTotalCells = otherTabsCells + targetRows * finalCols

    if (projectedTotalCells > GOOGLE_SHEETS_MAX_CELLS_LIMIT) {
      const maxAllowedRowsForTab = Math.floor(
        (GOOGLE_SHEETS_MAX_CELLS_LIMIT - otherTabsCells) / finalCols
      )
      if (neededRows > maxAllowedRowsForTab) {
        throw new Error(
          `Google Sheets ใกล้เต็มขีดจำกัด 10,000,000 เซลล์ (ต้องการ ${neededRows} แถว แต่เหลือพื้นที่อีก ${Math.max(0, maxAllowedRowsForTab - currentRows)} แถว)`
        )
      }
      // ขยายเฉพาะเท่าที่จำเป็นจริงโดยไม่เติม buffer เกินเพดาน
      await withGoogleApiRetry(
        () =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: {
              requests: [
                {
                  updateSheetProperties: {
                    properties: {
                      sheetId,
                      gridProperties: {
                        rowCount: neededRows,
                        columnCount: finalCols,
                      },
                    },
                    fields: 'gridProperties(rowCount,columnCount)',
                  },
                },
              ],
            },
          }),
        'ensureSheetCapacity:expandExact'
      )
      return
    }

    if (projectedTotalCells >= GOOGLE_SHEETS_MAX_CELLS_LIMIT * GOOGLE_SHEETS_CELL_WARNING_RATIO) {
      console.warn(
        `[Google Sheets Capacity Warning] Expanding '${sheetTitle}' brings spreadsheet to ${projectedTotalCells.toLocaleString()} / 10,000,000 cells`
      )
    }

    await withGoogleApiRetry(
      () =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: {
            requests: [
              {
                updateSheetProperties: {
                  properties: {
                    sheetId,
                    gridProperties: {
                      rowCount: targetRows,
                      columnCount: finalCols,
                    },
                  },
                  fields: 'gridProperties(rowCount,columnCount)',
                },
              },
            ],
          },
        }),
      'ensureSheetCapacity:expand'
    )
  } catch (err) {
    if (err instanceof Error && err.message.includes('10,000,000')) {
      throw err
    }
    console.warn('Google Sheets ensureSheetCapacity warning:', err)
  }
}

/**
 * ดึงดัชนีแถวพนักงานทั้งหมดใน Google Sheet ด้วยการเรียก API เพียง 1 ครั้ง (batchGet A:B และ J:J)
 */
export async function getSheetEmployeeIndex(
  sheets: any,
  spreadsheetId: string,
  sheetTitle: string
): Promise<SheetEmployeeIndex> {
  const safeTitle = escapeSheetTitle(sheetTitle)
  const res: any = await withGoogleApiRetry(
    () =>
      sheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges: [`${safeTitle}!A:B`, `${safeTitle}!J:J`],
      }),
    'getSheetEmployeeIndex'
  )

  const colAB: string[][] = res.data.valueRanges?.[0]?.values || []
  const colJ: string[][] = res.data.valueRanges?.[1]?.values || []
  const maxLen = Math.max(colAB.length, colJ.length)

  const poIdToRow = new Map<string, number>()
  const idCardToRow = new Map<string, number>()
  const rowMeta = new Map<number, { timestamp: string; poId: string }>()

  for (let i = 0; i < maxLen; i++) {
    const ts = (colAB[i]?.[0] || '').trim()
    const poId = (colAB[i]?.[1] || '').trim()
    const idCardRaw = (colJ[i]?.[0] || '').trim()

    // ข้ามแถวหัวข้อ (Importrange / Header)
    if (
      ts === 'Timestamp' ||
      ts === 'Importrange' ||
      poId === 'รหัสพนักงาน' ||
      idCardRaw === 'เลขบัตรประชาชน'
    ) {
      continue
    }

    const cleanId = idCardRaw.replace(/[^0-9]/g, '')
    if (!poId && !cleanId) continue

    const rowNum = i + 1 // 1-based row number in Google Sheet
    if (poId) poIdToRow.set(poId, rowNum)
    if (cleanId) idCardToRow.set(cleanId, rowNum)
    rowMeta.set(rowNum, { timestamp: ts, poId })
  }

  return {
    poIdToRow,
    idCardToRow,
    rowMeta,
    lastRowNumber: maxLen,
    uniqueIdCount: idCardToRow.size,
  }
}

/**
 * Reconcile พนักงานหลายคนพร้อมกันแบบ Batch ภายใต้ Distributed Sync Lock (กันแถวเบิ้ลข้าม Instance 100%)
 * - หากพบแถวเดิม (เช็คจาก po_id หรือ id_card): อัปเดตทับแถวเดิมผ่าน batchUpdate
 * - หากยังไม่พบใน Sheet: ต่อท้ายแถวใหม่แบบชุดผ่าน append (ไม่สร้างแถวซ้ำ)
 */
/**
 * Reconcile พนักงานหลายคนลง Google Sheet 1 ไฟล์ (Internal helper)
 */
async function reconcileSingleSheet(
  sheets: any,
  spreadsheetId: string,
  employees: Employee[],
  options?: {
    requestedTitle?: string
    skipIfTimestampMatches?: boolean
    existingIndex?: SheetEmployeeIndex
  }
): Promise<ReconcileResult> {
  const sheetTitle = await resolveSheetTitle(sheets, spreadsheetId, options?.requestedTitle)
  await ensureHeaders(sheets, spreadsheetId, sheetTitle)

  const safeTitle = escapeSheetTitle(sheetTitle)
  const index =
    options?.existingIndex || (await getSheetEmployeeIndex(sheets, spreadsheetId, sheetTitle))

  const updates: { range: string; values: (string | number | null)[][] }[] = []
  const rowsToAppend: (string | number | null)[][] = []
  const queuedUpdateRows = new Set<number>()
  const seenNewPoIds = new Set<string>()
  const seenNewIdCards = new Set<string>()
  let skipped = 0

  for (const emp of employees) {
    const targetPoId = emp.po_id?.trim() || ''
    const cleanIdCard = emp.id_card?.replace(/[^0-9]/g, '') || ''

    let targetRowIndex = -1
    if (targetPoId && index.poIdToRow.has(targetPoId)) {
      targetRowIndex = index.poIdToRow.get(targetPoId)!
    } else if (cleanIdCard && index.idCardToRow.has(cleanIdCard)) {
      targetRowIndex = index.idCardToRow.get(cleanIdCard)!
    }

    const rowData = employeeToRow(emp)

    if (targetRowIndex > 0) {
      if (queuedUpdateRows.has(targetRowIndex)) continue

      if (options?.skipIfTimestampMatches) {
        const meta = index.rowMeta.get(targetRowIndex)
        const expectedTs = String(rowData[0] ?? '').replace(/^'/, '').trim()
        if (meta && meta.timestamp === expectedTs && meta.poId === targetPoId) {
          skipped++
          continue
        }
      }

      queuedUpdateRows.add(targetRowIndex)
      updates.push({
        range: `${safeTitle}!A${targetRowIndex}:Y${targetRowIndex}`,
        values: [rowData],
      })
    } else {
      // กันการ append แถวซ้ำภายในรอบเดียวกัน
      if (
        (cleanIdCard && seenNewIdCards.has(cleanIdCard)) ||
        (targetPoId && seenNewPoIds.has(targetPoId))
      ) {
        continue
      }
      if (cleanIdCard) seenNewIdCards.add(cleanIdCard)
      if (targetPoId) seenNewPoIds.add(targetPoId)
      rowsToAppend.push(rowData)
    }
  }

  // 1. Batch Update แถวเดิมที่มีอยู่แล้ว
  const CHUNK_SIZE = 500
  for (let i = 0; i < updates.length; i += CHUNK_SIZE) {
    const chunk = updates.slice(i, i + CHUNK_SIZE)
    await withGoogleApiRetry(
      () =>
        sheets.spreadsheets.values.batchUpdate({
          spreadsheetId,
          requestBody: {
            valueInputOption: 'USER_ENTERED',
            data: chunk,
          },
        }),
      'reconcile:batchUpdate'
    )
  }

  // 2. Batch Append แถวใหม่ที่ยังไม่มีใน Sheet
  if (rowsToAppend.length > 0) {
    await ensureSheetCapacity(
      sheets,
      spreadsheetId,
      sheetTitle,
      index.lastRowNumber + rowsToAppend.length
    )

    for (let i = 0; i < rowsToAppend.length; i += CHUNK_SIZE) {
      const chunk = rowsToAppend.slice(i, i + CHUNK_SIZE)
      await withGoogleApiRetry(
        () =>
          sheets.spreadsheets.values.append({
            spreadsheetId,
            range: `${safeTitle}!A2:Y`,
            valueInputOption: 'USER_ENTERED',
            insertDataOption: 'INSERT_ROWS',
            requestBody: {
              values: chunk,
            },
          }),
        'reconcile:append'
      )
    }
  }

  return {
    updated: updates.length,
    appended: rowsToAppend.length,
    skipped,
    sheetIndex: index,
  }
}

/**
 * Reconcile พนักงานหลายคนพร้อมกันแบบ Batch ภายใต้ Distributed Sync Lock แยกรายชีต (กันแถวเบิ้ลข้าม Instance 100%)
 * - รองรับชีตหลัก (GOOGLE_SHEET_ID) และชีตเสริมสูงสุด 10 ชีต (GOOGLE_SHEET_ID_2..10)
 * - ซิงค์หลายชีตพร้อมกันแบบ Parallel (ทีละ GOOGLE_SHEETS_PARALLEL_CONCURRENCY ชีต) พร้อม Lock แยกแต่ละชีต
 * - หากชีตใดชีตหนึ่งมีปัญหา จะไม่กระทบการซิงค์ของชีตอื่น
 */
export async function reconcileEmployeesToSheet(
  employees: Employee[],
  options?: {
    spreadsheetId?: string
    requestedTitle?: string
    skipIfTimestampMatches?: boolean
    existingIndex?: SheetEmployeeIndex
    /** true เมื่อผู้เรียกถือ Distributed Lock ของชีตนั้นอยู่แล้ว (เช่น /api/cron/sync-sheets) */
    lockHeld?: boolean
    maxLockWaitMs?: number
  }
): Promise<ReconcileResult> {
  const client = getSheetsClient()
  if (!client) {
    console.warn('Google Sheets sync skipped: missing env credentials')
    return { updated: 0, appended: 0, skipped: 0, sheetIndex: null }
  }

  if (employees.length === 0) {
    return { updated: 0, appended: 0, skipped: 0, sheetIndex: options?.existingIndex || null }
  }

  const { sheets, targets } = client

  // กรณีระบุไฟล์ปลายทางเจาะจง (เช่น Cron ซิงค์รายชีต)
  if (options?.spreadsheetId) {
    const runSingle = () =>
      reconcileSingleSheet(sheets, options.spreadsheetId!, employees, options)

    if (options.lockHeld) {
      return runSingle()
    }

    const locked = await withGoogleSheetsSyncLock(runSingle, {
      lockKey: getSheetLockKey(options.spreadsheetId),
      ttlSeconds: 45,
      maxWaitMs: options.maxLockWaitMs ?? 20_000,
      onBusy: 'skip',
    })

    if (!locked.executed) {
      return { updated: 0, appended: 0, skipped: employees.length, busy: true, sheetIndex: null }
    }
    return locked.result
  }

  // กรณีซิงค์ทุกชีตที่ตั้งค่าไว้: รันแบบ Parallel (สูงสุด 4 ชีตพร้อมกัน) โดยแยก Lock รายชีต
  let primaryResult: ReconcileResult | null = null

  const sheetResults = await runWithConcurrency(
    targets,
    GOOGLE_SHEETS_PARALLEL_CONCURRENCY,
    async (target, idx): Promise<SheetSyncTargetResult> => {
      const isPrimary = idx === 0
      const runTarget = () =>
        reconcileSingleSheet(sheets, target.spreadsheetId, employees, {
          requestedTitle: (isPrimary ? options?.requestedTitle : undefined) || target.tabName,
          skipIfTimestampMatches: options?.skipIfTimestampMatches,
          existingIndex: isPrimary ? options?.existingIndex : undefined,
        })

      try {
        const res = options?.lockHeld
          ? await runTarget()
          : await (async () => {
              const locked = await withGoogleSheetsSyncLock(runTarget, {
                lockKey: getSheetLockKey(target.spreadsheetId),
                ttlSeconds: 45,
                maxWaitMs: options?.maxLockWaitMs ?? 20_000,
                onBusy: 'skip',
              })
              if (!locked.executed) {
                return {
                  updated: 0,
                  appended: 0,
                  skipped: employees.length,
                  busy: true,
                  sheetIndex: null,
                } as ReconcileResult
              }
              return locked.result
            })()

        if (isPrimary) primaryResult = res
        return {
          label: target.label,
          spreadsheetId: target.spreadsheetId,
          updated: res.updated,
          appended: res.appended,
          skipped: res.skipped,
          busy: res.busy,
        }
      } catch (err: any) {
        console.warn(
          `[Google Sheets ${target.label} sync warning] (${target.spreadsheetId}):`,
          err?.message || err
        )
        return {
          label: target.label,
          spreadsheetId: target.spreadsheetId,
          updated: 0,
          appended: 0,
          skipped: employees.length,
          error: err?.message || String(err),
        }
      }
    }
  )

  const base = primaryResult || {
    updated: 0,
    appended: 0,
    skipped: employees.length,
    busy: sheetResults.every((r) => r.busy),
    sheetIndex: null,
  }

  return {
    ...base,
    sheetResults,
  }
}

/**
 * 1. เพิ่มพนักงานใหม่ 1 คนลง Google Sheet (ภายใต้ Distributed Lock + ข้ามถ้า Webhook เขียนไปแล้ว)
 */
export async function appendEmployeeToSheet(emp: Employee, requestedTitle?: string) {
  try {
    await reconcileEmployeesToSheet([emp], {
      requestedTitle,
      skipIfTimestampMatches: true,
    })
  } catch (err: any) {
    console.error('Google Sheets appendEmployeeToSheet error:', err?.message || err)
  }
}

/**
 * 2. อัปเดตข้อมูลพนักงานใน Google Sheet (ภายใต้ Distributed Lock)
 */
export async function updateEmployeeInSheet(emp: Employee, requestedTitle?: string) {
  try {
    await reconcileEmployeesToSheet([emp], {
      requestedTitle,
      skipIfTimestampMatches: false,
    })
  } catch (err: any) {
    console.error('Google Sheets updateEmployeeInSheet error:', err?.message || err)
  }
}

/**
 * 3. สั่งซิงค์พนักงาน 1 คนแบบ Non-Blocking ด้วย Next.js after()
 * - ยุบการยิงซ้ำ 2 ทาง: หากระบบเปิดใช้ Supabase Webhook Trigger (ตั้ง SUPABASE_WEBHOOK_SECRET ไว้)
 *   หรืออยู่ในโหมด 'batch' (5+ ชีต / GOOGLE_SHEETS_SYNC_MODE=batch) จะข้ามการยิงซ้ำจากฝั่งหน้าเว็บ
 *   เพื่อลดโควตา Google API ลง 50% และกันแถวซ้ำ (Webhook หรือ Cron ทุก 5 นาทีจะเป็นคนซิงค์แทน)
 * - หากยังไม่ได้ตั้ง Webhook Secret จะซิงค์จากฝั่งเว็บเป็น Fallback อัตโนมัติ
 */
export function scheduleEmployeeSheetSync(
  emp: Employee,
  mode: 'create' | 'update' = 'update'
): void {
  const syncMode = getEffectiveSheetSyncMode()
  if (syncMode === 'batch') {
    return
  }

  // ถ้าระบบเปิด Supabase DB Trigger Webhook ไว้แล้ว ให้ Webhook เป็นช่องทางเดียวในการซิงค์พนักงานรายคน
  const webhookEnabled = Boolean(process.env.SUPABASE_WEBHOOK_SECRET?.trim())
  if (webhookEnabled) {
    return
  }

  const run = async () => {
    try {
      await reconcileEmployeesToSheet([emp], {
        skipIfTimestampMatches: mode === 'create',
        maxLockWaitMs: 15_000,
      })
    } catch (err: any) {
      console.warn(`Google Sheets background sync warning (${mode}):`, err?.message || err)
    }
  }

  try {
    after(run)
  } catch {
    // Fallback นอก Next.js Request Context
    void run()
  }
}

/**
 * 4. Sync พนักงานเป็นชุด (Batch Reconcile — ภายใต้ Distributed Lock ป้องกันแถวซ้ำอัตโนมัติ)
 */
export async function syncBatchEmployeesToSheet(
  employees: Employee[],
  requestedTitle?: string
) {
  try {
    const result = await reconcileEmployeesToSheet(employees, {
      requestedTitle,
      skipIfTimestampMatches: false,
    })
    return {
      count: result.updated + result.appended,
      updated: result.updated,
      appended: result.appended,
      busy: result.busy,
    }
  } catch (err: any) {
    console.error('Google Sheets syncBatchEmployeesToSheet error:', err)
    throw err
  }
}

/**
 * 5. สั่งซิงค์พนักงานเป็นชุดแบบ Non-Blocking ผ่าน Next.js after()
 * ใช้เมื่อมีการแก้ข้อมูลอ้างอิงร่วม (เช่น เปลี่ยนชื่อธนาคารใน Dropdown)
 * เพื่อให้พนักงานทุกคนที่ใช้ค่านั้นถูกอัปเดตลง Google Sheet MasterDEMS อัตโนมัติ
 */
export function scheduleBatchEmployeesSheetSync(
  loadEmployees: () => Promise<Employee[]>,
  label = 'batch-sync'
): void {
  const run = async () => {
    try {
      const employees = await loadEmployees()
      if (!employees || employees.length === 0) return
      const result = await reconcileEmployeesToSheet(employees, {
        skipIfTimestampMatches: false,
        maxLockWaitMs: 25_000,
      })
      console.log(
        `[Google Sheets ${label}] synced ${employees.length} employees (updated=${result.updated}, appended=${result.appended}, busy=${Boolean(result.busy)})`
      )
    } catch (err: any) {
      console.warn(`Google Sheets background ${label} warning:`, err?.message || err)
    }
  }

  try {
    after(run)
  } catch {
    void run()
  }
}
