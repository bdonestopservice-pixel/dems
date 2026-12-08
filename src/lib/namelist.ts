import type { NamelistEntry } from '@/types'

/** select string แบบกระชับสำหรับหน้า Namelist / Reports (ลด payload ~70% ไม่ดึงที่อยู่/ข้อมูลส่วนตัวที่ไม่ได้ใช้) */
export const NAMELIST_SELECT_SLIM = `
  id, date, employee_id, department_id, shift_id, work_status, oa_status, note, sort_order, created_at, updated_at,
  employees:employee_id (id, po_id, prefix, first_name, last_name, warehouse),
  departments:department_id (id, name, warehouse, type, shift_name),
  shifts:shift_id (id, warehouse, start_time, end_time, type)
`

/** select string แบบกระชับพร้อม inner join แผนกเพื่อกรองตามคลังที่ระดับ SQL */
export const NAMELIST_SELECT_INNER_DEPT_SLIM = `
  id, date, employee_id, department_id, shift_id, work_status, oa_status, note, sort_order, created_at, updated_at,
  employees:employee_id (id, po_id, prefix, first_name, last_name, warehouse),
  departments:department_id!inner (id, name, warehouse, type, shift_name),
  shifts:shift_id (id, warehouse, start_time, end_time, type)
`

/** select string สำหรับดึง namelist พร้อม join พนักงาน/แผนก/กะ (ครบทุกฟิลด์รวมที่อยู่) */
export const NAMELIST_SELECT = `
  *,
  employees:employee_id (id, po_id, prefix, first_name, last_name, warehouse, first_name_en, last_name_en, gender, dob, phone, id_card, start_date, ops_id, address_full, address_no, address_moo, address_trok, address_soi, address_road, address_tambon, address_amphoe, address_province, address_zipcode),
  departments:department_id (id, name, warehouse, type, shift_name),
  shifts:shift_id (id, warehouse, start_time, end_time, type)
`

/** select string สำหรับดึง namelist พร้อม inner join แผนกเพื่อกรองตามคลังที่ระดับฐานข้อมูล (SQL level) */
export const NAMELIST_SELECT_INNER_DEPT = `
  *,
  employees:employee_id (id, po_id, prefix, first_name, last_name, warehouse, first_name_en, last_name_en, gender, dob, phone, id_card, start_date, ops_id, address_full, address_no, address_moo, address_trok, address_soi, address_road, address_tambon, address_amphoe, address_province, address_zipcode),
  departments:department_id!inner (id, name, warehouse, type, shift_name),
  shifts:shift_id (id, warehouse, start_time, end_time, type)
`

/** ตัด HH:MM:SS → HH:MM */
export function hhmm(t?: string | null): string {
  return t ? t.slice(0, 5) : ''
}

/**
 * แปลงเวลาเริ่มกะเป็นลำดับนาทีตามรอบวันทำงาน (Operational Workday Order)
 * กะแรกของวันเริ่มที่ 06:00 (0) → 23:59 (1079) → 24:00/00:00 (1080) → 05:59 ของอีกวัน (1439)
 * เพื่อให้เรียงตรงตามใบลงเวลาจริง (เช่น 06:00, 08:00, ..., 23:00, 24:00, 01:00, 03:00, ..., 05:00)
 */
export function getWorkdayShiftSortOrder(timeStr?: string | null): number {
  if (!timeStr) return 99999
  const parts = timeStr.trim().split(':')
  const h = parseInt(parts[0], 10)
  const m = parseInt(parts[1] || '0', 10)
  if (isNaN(h) || isNaN(m)) return 99999
  const normalizedHour = h === 24 ? 0 : h
  const minutes = normalizedHour * 60 + m
  return minutes >= 360 ? minutes - 360 : minutes + (1440 - 360)
}

/** เปรียบเทียบลำดับกะทำงานตามรอบวัน (06:00 → 05:59 ของอีกวัน) พร้อมเทียบเวลาเลิกกะกรณีเริ่มพร้อมกัน */
export function compareWorkdayShift(
  aStart?: string | null,
  aEnd?: string | null,
  bStart?: string | null,
  bEnd?: string | null
): number {
  const diffStart = getWorkdayShiftSortOrder(aStart) - getWorkdayShiftSortOrder(bStart)
  if (diffStart !== 0) return diffStart
  return getWorkdayShiftSortOrder(aEnd) - getWorkdayShiftSortOrder(bEnd)
}

/**
 * เปรียบเทียบลำดับพนักงานตามลำดับที่แอดมินคีย์จริงตามใบลงเวลา (Keying Order)
 * 1) sort_order (ตัวเลขรันอัตโนมัติจาก DB ที่รักษาลำดับแม้เพิ่มหลายคนพร้อมกัน)
 * 2) created_at (fallback กรณีข้อมูลเก่าหรือยังไม่มี sort_order)
 * 3) id (tie-breaker คงที่)
 */
export function compareKeyingOrder(
  a: { sort_order?: number | null; created_at?: string | null; id?: string | null },
  b: { sort_order?: number | null; created_at?: string | null; id?: string | null }
): number {
  const aOrder = typeof a.sort_order === 'number' && !isNaN(a.sort_order) ? a.sort_order : null
  const bOrder = typeof b.sort_order === 'number' && !isNaN(b.sort_order) ? b.sort_order : null
  if (aOrder !== null && bOrder !== null && aOrder !== bOrder) {
    return aOrder - bOrder
  }
  const timeCmp = (a.created_at || '').localeCompare(b.created_at || '')
  if (timeCmp !== 0) return timeCmp
  return (a.id || '').localeCompare(b.id || '')
}

export function formatShiftRange(start?: string | null, end?: string | null): string {
  if (!start || !end) return '—'
  return `${hhmm(start)}–${hhmm(end)}`
}

export function employeeFullName(e: { prefix?: string | null; first_name?: string | null; last_name?: string | null }): string {
  // ไม่แสดงคำนำหน้า (prefix) ในหน้า Namelist / จัดแพลนพนักงาน
  return `${e.first_name || ''} ${e.last_name || ''}`.trim()
}

/** แปลงแถวจาก Supabase (มี join) เป็น NamelistEntry */
export function mapNamelistRow(row: any): NamelistEntry {
  return {
    id: row.id,
    date: row.date,
    employee_id: row.employee_id,
    department_id: row.department_id,
    shift_id: row.shift_id,
    work_status: row.work_status,
    oa_status: row.oa_status || '-',
    note: row.note,
    sort_order: typeof row.sort_order === 'number' ? row.sort_order : row.sort_order != null ? Number(row.sort_order) : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    po_id: row.employees?.po_id,
    prefix: row.employees?.prefix || '',
    first_name: row.employees?.first_name || '',
    last_name: row.employees?.last_name || '',
    gender: row.employees?.gender || '',
    first_name_en: row.employees?.first_name_en || '',
    last_name_en: row.employees?.last_name_en || '',
    dob: row.employees?.dob || '',
    phone: row.employees?.phone || '',
    id_card: row.employees?.id_card || '',
    start_date: row.employees?.start_date || '',
    ops_id: row.employees?.ops_id || '',
    address_full: row.employees?.address_full || '',
    address_no: row.employees?.address_no || '',
    address_moo: row.employees?.address_moo || '',
    address_trok: row.employees?.address_trok || '',
    address_soi: row.employees?.address_soi || '',
    address_road: row.employees?.address_road || '',
    address_tambon: row.employees?.address_tambon || '',
    address_amphoe: row.employees?.address_amphoe || '',
    address_province: row.employees?.address_province || '',
    address_zipcode: row.employees?.address_zipcode || '',
    department_name: row.departments?.name,
    department_type: row.departments?.type,
    department_shift_name: row.departments?.shift_name,
    shift_start: row.shifts?.start_time,
    shift_end: row.shifts?.end_time,
    shift_type: row.shifts?.type,
    // คลังของรายการ: กะ → แผนก → คลังของพนักงาน
    warehouse:
      row.shifts?.warehouse || row.departments?.warehouse || row.employees?.warehouse || null,
  }
}

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}
