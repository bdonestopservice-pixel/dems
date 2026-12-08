import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'
import { verifySession } from '@/lib/auth/session'
import { getLiveUserWarehouses } from '@/lib/auth/warehouse-auth'
import { recordAuditLog } from '@/lib/audit-log'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function isMissingTableError(err: any): boolean {
  if (!err) return false
  const code = String(err.code || '')
  const msg = String(err.message || '').toLowerCase()
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('report_verifications') && (msg.includes('does not exist') || msg.includes('could not find'))
  )
}

// GET /api/reports/verifications?date=YYYY-MM-DD&warehouse=SOCE|all
export async function GET(request: NextRequest) {
  const token = request.cookies.get('dems_session')?.value
  const session = token ? await verifySession(token) : null
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  if (session.role !== 'super_admin' && session.role !== 'payroll') {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์เข้าถึงข้อมูลรายงาน' }, { status: 403 })
  }

  const { searchParams } = request.nextUrl
  const date = searchParams.get('date') || ''
  const warehouse = searchParams.get('warehouse') || 'all'

  if (!DATE_RE.test(date)) {
    return NextResponse.json({ error: 'รูปแบบวันที่ไม่ถูกต้อง' }, { status: 400 })
  }

  const isSuperAdmin = session.role === 'super_admin'
  const permitted = isSuperAdmin ? null : await getLiveUserWarehouses(session)

  if (warehouse !== 'all' && permitted && !permitted.includes(warehouse)) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์เข้าถึงคลังนี้' }, { status: 403 })
  }

  const supabase = createServerSupabaseClient()
  let query = supabase
    .from('report_verifications')
    .select('id, date, warehouse, sheet_key, department_name, shift_label, verified_by, verified_by_name, verified_at')
    .eq('date', date)

  if (warehouse !== 'all') {
    query = query.eq('warehouse', warehouse)
  } else if (!isSuperAdmin && permitted && permitted.length > 0) {
    query = query.in('warehouse', permitted)
  } else if (!isSuperAdmin && permitted && permitted.length === 0) {
    return NextResponse.json({ verifications: [], table_missing: false })
  }

  const { data, error } = await query

  if (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json({ verifications: [], table_missing: true })
    }
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({
    verifications: data || [],
    table_missing: false,
  })
}

// POST /api/reports/verifications
// Body: { date, warehouse, sheet_key, verified: boolean, department_name?, shift_label? }
export async function POST(request: NextRequest) {
  const token = request.cookies.get('dems_session')?.value
  const session = token ? await verifySession(token) : null
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  if (session.role !== 'super_admin' && session.role !== 'payroll') {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์ยืนยันการตรวจใบลงเวลา' }, { status: 403 })
  }

  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const date = String(body.date || '').trim()
  const warehouse = String(body.warehouse || '').trim()
  const sheetKey = String(body.sheet_key || '').trim()
  const verified = Boolean(body.verified)
  const departmentName = body.department_name ? String(body.department_name).trim() : null
  const shiftLabel = body.shift_label ? String(body.shift_label).trim() : null

  if (!DATE_RE.test(date) || !warehouse || !sheetKey) {
    return NextResponse.json(
      { error: 'ข้อมูลไม่ครบถ้วน (ต้องระบุ date, warehouse, sheet_key)' },
      { status: 400 }
    )
  }

  const isSuperAdmin = session.role === 'super_admin'
  if (!isSuperAdmin) {
    const permitted = await getLiveUserWarehouses(session)
    if (!permitted.includes(warehouse)) {
      return NextResponse.json({ error: 'ไม่มีสิทธิ์ยืนยันใบของคลังนี้' }, { status: 403 })
    }
  }

  const supabase = createServerSupabaseClient()

  if (verified) {
    const nowIso = new Date().toISOString()
    const { data, error } = await supabase
      .from('report_verifications')
      .upsert(
        {
          date,
          warehouse,
          sheet_key: sheetKey,
          department_name: departmentName,
          shift_label: shiftLabel,
          verified_by: session.userId,
          verified_by_name: session.name,
          verified_at: nowIso,
        },
        { onConflict: 'date,warehouse,sheet_key' }
      )
      .select('id, date, warehouse, sheet_key, department_name, shift_label, verified_by, verified_by_name, verified_at')
      .single()

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'ยังไม่ได้สร้างตาราง report_verifications ใน Supabase (กรุณารัน supabase/add_report_verifications.sql)', table_missing: true },
          { status: 503 }
        )
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    recordAuditLog({
      request,
      session,
      action: 'UPDATE',
      menu: 'reports',
      warehouse,
      targetId: sheetKey,
      targetName: `${departmentName || 'ใบลงเวลา'} (${date})`,
      summary: `ยืนยันตรวจใบลงเวลา แผนก ${departmentName || '—'} กะ ${shiftLabel || '—'} วันที่ ${date} คลัง ${warehouse}`,
      meta: { date, warehouse, sheet_key: sheetKey, verified: true },
    })

    return NextResponse.json({ ok: true, verification: data })
  } else {
    const { error } = await supabase
      .from('report_verifications')
      .delete()
      .eq('date', date)
      .eq('warehouse', warehouse)
      .eq('sheet_key', sheetKey)

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'ยังไม่ได้สร้างตาราง report_verifications ใน Supabase (กรุณารัน supabase/add_report_verifications.sql)', table_missing: true },
          { status: 503 }
        )
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    recordAuditLog({
      request,
      session,
      action: 'UPDATE',
      menu: 'reports',
      warehouse,
      targetId: sheetKey,
      targetName: `${departmentName || 'ใบลงเวลา'} (${date})`,
      summary: `ยกเลิกสถานะตรวจใบลงเวลา แผนก ${departmentName || '—'} กะ ${shiftLabel || '—'} วันที่ ${date} คลัง ${warehouse}`,
      meta: { date, warehouse, sheet_key: sheetKey, verified: false },
    })

    return NextResponse.json({ ok: true, verification: null })
  }
}
