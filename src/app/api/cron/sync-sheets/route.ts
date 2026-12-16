import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'
import { verifySession } from '@/lib/auth/session'
import {
  getSheetsClient,
  resolveSheetTitle,
  getSheetEmployeeIndex,
  getSpreadsheetHealth,
  reconcileEmployeesToSheet,
  type SheetEmployeeIndex,
} from '@/lib/google-sheets'
import {
  withGoogleSheetsSyncLock,
  GOOGLE_SHEETS_EMPLOYEES_LOCK_KEY,
} from '@/lib/google-sheets-lock'
import type { Employee } from '@/types'

export const dynamic = 'force-dynamic'
export const revalidate = 0
export const maxDuration = 60

function formatEmployeeRecord(emp: any): Employee {
  return {
    ...emp,
    warehouse_name: emp.warehouses?.name || emp.warehouse,
    bank_name: emp.banks?.name || undefined,
    bank_code: emp.banks?.code || undefined,
  }
}

/**
 * ดึงพนักงานที่มีการสร้างหรือแก้ไขในช่วง cutoffTime (รองรับ pagination กรณีนำเข้าก้อนใหญ่ > 1,000 คน)
 */
async function fetchRecentEmployees(
  supabase: ReturnType<typeof createServerSupabaseClient>,
  cutoffIso: string
): Promise<Employee[]> {
  const PAGE_SIZE = 1000
  const results: Employee[] = []
  let from = 0

  while (true) {
    const { data, error } = await supabase
      .from('employees')
      .select(`
        *,
        warehouses:warehouse (id, name),
        banks:bank_id (id, name, code)
      `)
      .or(`updated_at.gte.${cutoffIso},created_at.gte.${cutoffIso}`)
      .order('po_id', { ascending: true, nullsFirst: false })
      .range(from, from + PAGE_SIZE - 1)

    if (error) throw error
    if (!data || data.length === 0) break

    for (const emp of data) {
      results.push(formatEmployeeRecord(emp))
    }

    if (data.length < PAGE_SIZE) break
    from += PAGE_SIZE
  }

  return results
}

/**
 * ดึงข้อมูลพนักงานแบบเต็มตามรายการ UUID (แบ่ง chunk ทีละ 200 เพื่อไม่ให้ query string ยาวเกินกำหนด)
 */
async function fetchEmployeesByIds(
  supabase: ReturnType<typeof createServerSupabaseClient>,
  ids: string[]
): Promise<Employee[]> {
  if (ids.length === 0) return []
  const CHUNK_SIZE = 200
  const results: Employee[] = []

  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE)
    const { data, error } = await supabase
      .from('employees')
      .select(`
        *,
        warehouses:warehouse (id, name),
        banks:bank_id (id, name, code)
      `)
      .in('id', chunk)
      .order('po_id', { ascending: true, nullsFirst: false })

    if (error) throw error
    for (const emp of data || []) {
      results.push(formatEmployeeRecord(emp))
    }
  }

  return results
}

/**
 * ตรวจหาพนักงานทั้งหมดใน Supabase ที่ยังไม่มีอยู่ใน Google Sheet (Self-Healing Diff)
 * รองรับกรณีมีการยิง API ตรงเข้า Supabase หรือย้อนเวลา timestamp
 */
async function findMissingEmployeeIds(
  supabase: ReturnType<typeof createServerSupabaseClient>,
  sheetIndex: SheetEmployeeIndex
): Promise<string[]> {
  const PAGE_SIZE = 1000
  const missingIds: string[] = []
  let from = 0

  while (true) {
    const { data, error } = await supabase
      .from('employees')
      .select('id, po_id, id_card')
      .order('po_id', { ascending: true, nullsFirst: false })
      .range(from, from + PAGE_SIZE - 1)

    if (error) throw error
    if (!data || data.length === 0) break

    for (const row of data) {
      const poId = row.po_id?.trim() || ''
      const cleanIdCard = row.id_card?.replace(/[^0-9]/g, '') || ''
      const existsInSheet =
        (poId && sheetIndex.poIdToRow.has(poId)) ||
        (cleanIdCard && sheetIndex.idCardToRow.has(cleanIdCard))

      if (!existsInSheet) {
        missingIds.push(row.id)
      }
    }

    if (data.length < PAGE_SIZE) break
    from += PAGE_SIZE
  }

  return missingIds
}

/**
 * GET & POST /api/cron/sync-sheets
 *
 * ทำหน้าที่ Reconcile ข้อมูลพนักงานระหว่าง Supabase Database และ Google Sheets แบบ Batch
 * ทำงานภายใต้ Distributed Sync Lock เพื่อป้องกันการเขียนชนกับ Webhook / หน้าเว็บจนเกิดแถวซ้ำ
 */
export async function GET(request: NextRequest) {
  return handleSync(request)
}

export async function POST(request: NextRequest) {
  return handleSync(request)
}

async function handleSync(request: NextRequest) {
  try {
    // ตรวจสอบสิทธิ์: CRON_SECRET / SUPABASE_WEBHOOK_SECRET / Vercel Cron Header / Session (super_admin, admin)
    const authHeader = request.headers.get('authorization')
    const webhookHeader = request.headers.get('x-webhook-secret')
    const cronSecret = process.env.CRON_SECRET
    const webhookSecret = process.env.SUPABASE_WEBHOOK_SECRET
    const isVercelCron = Boolean(request.headers.get('x-vercel-cron'))

    let isAuthorized = false

    if (
      cronSecret &&
      (authHeader === `Bearer ${cronSecret}` || webhookHeader === cronSecret)
    ) {
      isAuthorized = true
    } else if (
      webhookSecret &&
      (authHeader === `Bearer ${webhookSecret}` || webhookHeader === webhookSecret)
    ) {
      isAuthorized = true
    } else if (!cronSecret && isVercelCron) {
      isAuthorized = true
    } else {
      const token = request.cookies.get('dems_session')?.value
      if (token) {
        const session = await verifySession(token)
        if (session && (session.role === 'super_admin' || session.role === 'admin')) {
          isAuthorized = true
        }
      }
    }

    if (!isAuthorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { searchParams } = request.nextUrl
    const action = searchParams.get('action') || 'reconcile'
    const hours = Math.max(1, parseInt(searchParams.get('hours') || '2', 10))
    const forceDiff = searchParams.get('diff') === 'true' || action === 'diff'

    const supabase = createServerSupabaseClient()

    // โหมด Full / Init: ดึงทั้งหมดแบบแบ่งหน้าแล้ว Reconcile แบบ Batch ภายใต้ Distributed Lock
    if (action === 'init' || action === 'full') {
      const PAGE_SIZE = 1000
      const allEmployees: Employee[] = []
      let from = 0
      while (true) {
        const { data, error } = await supabase
          .from('employees')
          .select(`
            *,
            warehouses:warehouse (id, name),
            banks:bank_id (id, name, code)
          `)
          .order('po_id', { ascending: true, nullsFirst: false })
          .range(from, from + PAGE_SIZE - 1)

        if (error) throw error
        if (!data || data.length === 0) break
        for (const emp of data) allEmployees.push(formatEmployeeRecord(emp))
        if (data.length < PAGE_SIZE) break
        from += PAGE_SIZE
      }

      const result = await reconcileEmployeesToSheet(allEmployees, {
        skipIfTimestampMatches: false,
      })

      return NextResponse.json({
        success: true,
        action,
        totalChecked: allEmployees.length,
        updated: result.updated,
        appended: result.appended,
        skipped: result.skipped,
        busy: result.busy || false,
        timestamp: new Date().toISOString(),
      })
    }

    // 1. ดึงจำนวนพนักงานรวมใน Supabase + พนักงานที่มีการสร้าง/แก้ไขล่าสุด (ยังไม่ถือ Lock เพื่อความเร็ว)
    const cutoffIso = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString()
    const [{ count: dbTotalCount }, recentEmployees] = await Promise.all([
      supabase.from('employees').select('id', { count: 'exact', head: true }),
      action === 'diff' ? Promise.resolve([] as Employee[]) : fetchRecentEmployees(supabase, cutoffIso),
    ])

    // เช็ค diff ทั้งตารางเมื่อสั่ง action=diff หรือทุกต้นชั่วโมง (นาที 0-4) เพื่อเก็บตกทุกกรณี
    const isHourlyDiffTick = new Date().getUTCMinutes() < 5
    const shouldCheckMissingDiff = forceDiff || isHourlyDiffTick

    if (recentEmployees.length === 0 && !shouldCheckMissingDiff) {
      return NextResponse.json({
        success: true,
        action: 'reconcile',
        message: 'No employees modified within the timeframe.',
        updated: 0,
        appended: 0,
        skipped: 0,
        dbTotalCount: dbTotalCount ?? null,
        timestamp: new Date().toISOString(),
      })
    }

    const client = getSheetsClient()
    if (!client) {
      return NextResponse.json(
        { error: 'Google Sheets credentials are not configured' },
        { status: 500 }
      )
    }

    // 2. ถือ Distributed Sync Lock ตลอดขั้นตอน อ่าน Sheet -> อัปเดต -> เพิ่มแถวตกหล่น (รองรับทั้งชีตหลักและชีตที่ 2)
    const lockOutcome = await withGoogleSheetsSyncLock(
      async () => {
        const syncOneTarget = async (target: { spreadsheetId: string; tabName?: string; label: string }) => {
          const sheetTitle = await resolveSheetTitle(client.sheets, target.spreadsheetId, target.tabName)
          const [sheetIndex, sheetHealth] = await Promise.all([
            getSheetEmployeeIndex(client.sheets, target.spreadsheetId, sheetTitle),
            shouldCheckMissingDiff
              ? getSpreadsheetHealth(client.sheets, target.spreadsheetId, sheetTitle)
              : Promise.resolve(null),
          ])

          let totalUpdated = 0
          let totalAppended = 0
          let totalSkipped = 0

          if (recentEmployees.length > 0) {
            const recRes = await reconcileEmployeesToSheet(recentEmployees, {
              spreadsheetId: target.spreadsheetId,
              requestedTitle: sheetTitle,
              skipIfTimestampMatches: true,
              existingIndex: sheetIndex,
              lockHeld: true,
            })
            totalUpdated += recRes.updated
            totalAppended += recRes.appended
            totalSkipped += recRes.skipped
          }

          // ตรวจหาพนักงานตกหล่น (กรณี Sheet มีจำนวนน้อยกว่า DB)
          let missingSynced = 0
          const estimatedSheetCount = sheetIndex.uniqueIdCount + totalAppended
          const needsDiffHealing =
            forceDiff ||
            (typeof dbTotalCount === 'number' && estimatedSheetCount < dbTotalCount)

          if (needsDiffHealing) {
            const freshIndex =
              totalAppended > 0
                ? await getSheetEmployeeIndex(client.sheets, target.spreadsheetId, sheetTitle)
                : sheetIndex
            const missingIds = await findMissingEmployeeIds(supabase, freshIndex)

            if (missingIds.length > 0) {
              const missingEmployees = await fetchEmployeesByIds(supabase, missingIds)
              const diffRes = await reconcileEmployeesToSheet(missingEmployees, {
                spreadsheetId: target.spreadsheetId,
                requestedTitle: sheetTitle,
                skipIfTimestampMatches: false,
                existingIndex: freshIndex,
                lockHeld: true,
              })
              missingSynced = diffRes.appended
              totalAppended += diffRes.appended
              totalUpdated += diffRes.updated
            }
          }

          return {
            label: target.label,
            spreadsheetId: target.spreadsheetId,
            totalUpdated,
            totalAppended,
            totalSkipped,
            missingSynced,
            sheetUniqueIdsBefore: sheetIndex.uniqueIdCount,
            sheetHealth,
          }
        }

        // ซิงค์ชีตหลักก่อนเสมอ
        const primary = await syncOneTarget(client.targets[0])

        // ซิงค์ชีตที่ 2 (ถ้าตั้ง GOOGLE_SHEET_ID_2 ไว้) แบบแยก Error เพื่อไม่ให้กระทบชีตหลัก
        const secondaryResults: Array<Record<string, unknown>> = []
        for (const extraTarget of client.targets.slice(1)) {
          try {
            const res = await syncOneTarget(extraTarget)
            secondaryResults.push(res)
          } catch (err: any) {
            console.warn(
              `[Cron sync ${extraTarget.label} warning] (${extraTarget.spreadsheetId}):`,
              err?.message || err
            )
            secondaryResults.push({
              label: extraTarget.label,
              spreadsheetId: extraTarget.spreadsheetId,
              error: err?.message || String(err),
            })
          }
        }

        return {
          ...primary,
          secondaryResults,
        }
      },
      {
        lockKey: GOOGLE_SHEETS_EMPLOYEES_LOCK_KEY,
        ttlSeconds: 55,
        maxWaitMs: 12_000,
        onBusy: 'skip',
      }
    )

    if (!lockOutcome.executed) {
      return NextResponse.json({
        success: true,
        action,
        skippedDueToLock: true,
        message: 'Another Google Sheets sync is currently in progress.',
        timestamp: new Date().toISOString(),
      })
    }

    const r = lockOutcome.result
    return NextResponse.json({
      success: true,
      action,
      lockMode: lockOutcome.lockMode,
      recentChecked: recentEmployees.length,
      updated: r.totalUpdated,
      appended: r.totalAppended,
      skipped: r.totalSkipped,
      missingSynced: r.missingSynced,
      dbTotalCount: dbTotalCount ?? null,
      sheetUniqueIdsBefore: r.sheetUniqueIdsBefore,
      sheetHealth: r.sheetHealth,
      secondaryResults: r.secondaryResults,
      timestamp: new Date().toISOString(),
    })
  } catch (err: any) {
    console.error('Cron sync route fatal error:', err)
    return NextResponse.json(
      { error: err?.message || 'Internal Server Error' },
      { status: 500 }
    )
  }
}
