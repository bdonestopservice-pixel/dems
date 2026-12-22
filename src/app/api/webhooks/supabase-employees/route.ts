import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'
import { verifySession } from '@/lib/auth/session'
import {
  reconcileEmployeesToSheet,
  getEffectiveSheetSyncMode,
} from '@/lib/google-sheets'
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
 * POST /api/webhooks/supabase-employees
 *
 * รองรับการแจ้งเตือนแบบ Real-Time ทันทีเมื่อมีการ INSERT หรือ UPDATE ตาราง employees ใน Supabase โดยตรง
 * (ไม่ว่าจะผ่าน Supabase REST API, SQL Editor, Table Editor หรือสคริปต์ภายนอก)
 *
 * รองรับ Payload 3 รูปแบบ:
 * 1. Supabase Database Webhook มาตรฐาน: { type: 'INSERT'|'UPDATE', table: 'employees', record: { id: '...' } }
 * 2. Statement-level pg_net Trigger (เหมาะกับ Bulk Insert หลายร้อยแถวในครั้งเดียว): { mode: 'reconcile', minutes: 10 }
 * 3. รายการ ID เฉพาะเจาะจง: { ids: ['uuid1', 'uuid2'] }
 */
export async function POST(request: NextRequest) {
  try {
    const webhookSecret = process.env.SUPABASE_WEBHOOK_SECRET || process.env.CRON_SECRET
    const authHeader = request.headers.get('authorization')
    const headerSecret = request.headers.get('x-webhook-secret')
    const querySecret = request.nextUrl.searchParams.get('secret')

    let isAuthorized = false

    if (
      webhookSecret &&
      (authHeader === `Bearer ${webhookSecret}` ||
        headerSecret === webhookSecret ||
        querySecret === webhookSecret)
    ) {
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

    // หากอยู่ในโหมด Batch (ตั้ง GOOGLE_SHEETS_SYNC_MODE=batch หรือมีตั้งแต่ 5 ชีตขึ้นไป)
    // ให้พักการยิงสดรายคน แล้วปล่อยให้ Cron (/api/cron/sync-sheets ทุก 5 นาที) รวบซิงค์แบบ Batch Parallel ทีเดียว
    const forceImmediate = request.nextUrl.searchParams.get('immediate') === 'true'
    if (!forceImmediate && getEffectiveSheetSyncMode() === 'batch') {
      return NextResponse.json(
        {
          success: true,
          mode: 'batch',
          deferredToCron: true,
          message: 'Deferred to 5-minute batch cron sync to optimize Google Sheets API quota for multi-sheet scale.',
          timestamp: new Date().toISOString(),
        },
        { status: 202 }
      )
    }

    let body: any = {}
    try {
      body = await request.json()
    } catch {
      body = {}
    }

    const supabase = createServerSupabaseClient()
    let employeesToSync: Employee[] = []

    // รูปแบบที่ 1: Supabase Database Webhook ({ type, table, record })
    if (body?.record?.id) {
      const { data, error } = await supabase
        .from('employees')
        .select(`
          *,
          warehouses:warehouse (id, name),
          banks:bank_id (id, name, code)
        `)
        .eq('id', body.record.id)
        .maybeSingle()

      if (error) throw error
      if (data) employeesToSync = [formatEmployeeRecord(data)]
    }
    // รูปแบบที่ 3: รายการ UUID ({ ids: [...] })
    else if (Array.isArray(body?.ids) && body.ids.length > 0) {
      const ids: string[] = body.ids.filter((id: unknown) => typeof id === 'string')
      const CHUNK = 200
      for (let i = 0; i < ids.length; i += CHUNK) {
        const { data, error } = await supabase
          .from('employees')
          .select(`
            *,
            warehouses:warehouse (id, name),
            banks:bank_id (id, name, code)
          `)
          .in('id', ids.slice(i, i + CHUNK))
          .order('po_id', { ascending: true, nullsFirst: false })

        if (error) throw error
        for (const emp of data || []) {
          employeesToSync.push(formatEmployeeRecord(emp))
        }
      }
    }
    // รูปแบบที่ 2 (ค่าเริ่มต้น): Statement-level Trigger -> Reconcile แถวที่เพิ่งเพิ่ม/แก้ไขในช่วงล่าสุด
    else {
      const minutes = Math.max(1, Math.min(1440, Number(body?.minutes) || 15))
      const cutoffIso = new Date(Date.now() - minutes * 60 * 1000).toISOString()
      const PAGE_SIZE = 1000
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
          employeesToSync.push(formatEmployeeRecord(emp))
        }
        if (data.length < PAGE_SIZE) break
        from += PAGE_SIZE
      }
    }

    if (employeesToSync.length === 0) {
      return NextResponse.json({
        success: true,
        updated: 0,
        appended: 0,
        skipped: 0,
        timestamp: new Date().toISOString(),
      })
    }

    const result = await reconcileEmployeesToSheet(employeesToSync, {
      skipIfTimestampMatches: !body?.record?.id,
      maxLockWaitMs: 20_000,
    })

    if (result.busy) {
      return NextResponse.json(
        {
          success: true,
          deferredToCron: true,
          checked: employeesToSync.length,
          message: 'Another Google Sheets sync is currently running; remaining updates will sync shortly.',
          timestamp: new Date().toISOString(),
        },
        { status: 202 }
      )
    }

    return NextResponse.json({
      success: true,
      mode: 'realtime',
      checked: employeesToSync.length,
      updated: result.updated,
      appended: result.appended,
      skipped: result.skipped,
      sheetResults: result.sheetResults,
      timestamp: new Date().toISOString(),
    })
  } catch (err: any) {
    console.error('Supabase employee webhook error:', err)
    return NextResponse.json(
      { error: err?.message || 'Internal Server Error' },
      { status: 500 }
    )
  }
}
