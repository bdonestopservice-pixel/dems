import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'
import { verifySession } from '@/lib/auth/session'
import { recordAuditLog } from '@/lib/audit-log'
import { scheduleBatchEmployeesSheetSync } from '@/lib/google-sheets'
import type { Employee } from '@/types'

type Ctx = { params: Promise<{ id: string }> }

export async function PATCH(request: NextRequest, context: Ctx) {
  const token = request.cookies.get('dems_session')?.value
  const session = token ? await verifySession(token) : null
  if (!session || session.role !== 'super_admin') {
    return NextResponse.json({ error: 'เฉพาะ Super Admin เท่านั้น' }, { status: 403 })
  }

  const { id } = await context.params
  const body = await request.json()
  const supabase = createServerSupabaseClient()

  // เก็บชื่อเดิมไว้เทียบว่ามีการเปลี่ยนชื่อธนาคารหรือไม่
  const { data: prevBank } = await supabase
    .from('banks')
    .select('id, name, code')
    .eq('id', id)
    .maybeSingle()

  const updatePayload: Record<string, any> = {}
  if (body.name !== undefined) updatePayload.name = body.name
  if (body.code !== undefined) updatePayload.code = body.code
  if (body.warehouses !== undefined && Array.isArray(body.warehouses)) {
    updatePayload.warehouses = body.warehouses
  }

  let { data, error } = await supabase
    .from('banks')
    .update(updatePayload)
    .eq('id', id)
    .select()
    .single()

  if (error && error.message.includes('warehouses')) {
    delete updatePayload.warehouses
    const fallback = await supabase
      .from('banks')
      .update(updatePayload)
      .eq('id', id)
      .select()
      .single()
    data = fallback.data
    error = fallback.error
  }

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // หากชื่อหรือรหัสธนาคารเปลี่ยน ให้แตะ updated_at ของพนักงานทุกคนที่ใช้ธนาคารนี้
  // และสั่งซิงค์ลง Google Sheet MasterDEMS แบบ Non-Blocking ทันที
  const bankNameChanged =
    body.name !== undefined &&
    prevBank &&
    String(prevBank.name || '').trim() !== String(data.name || '').trim()
  const bankCodeChanged =
    body.code !== undefined &&
    prevBank &&
    String(prevBank.code || '').trim() !== String(data.code || '').trim()

  if (bankNameChanged || bankCodeChanged) {
    const nowIso = new Date().toISOString()
    // 1. อัปเดต updated_at เพื่อให้ Cron sync-sheets เก็บตกได้ด้วยหากเกิดเหตุขัดข้อง
    await supabase
      .from('employees')
      .update({ updated_at: nowIso })
      .eq('bank_id', id)

    // 2. ซิงค์พนักงานที่ใช้ธนาคารนี้ลง Google Sheet MasterDEMS ทันทีใน Background
    scheduleBatchEmployeesSheetSync(async () => {
      const bgSupabase = createServerSupabaseClient()
      const allAffected: Employee[] = []
      const PAGE_SIZE = 1000
      let from = 0

      while (true) {
        const { data: rows, error: empErr } = await bgSupabase
          .from('employees')
          .select(`
            *,
            warehouses:warehouse (id, name),
            banks:bank_id (id, name, code)
          `)
          .eq('bank_id', id)
          .order('id', { ascending: true })
          .range(from, from + PAGE_SIZE - 1)

        if (empErr) {
          console.error('Failed to fetch employees for bank sheet sync:', empErr)
          break
        }
        if (!rows || rows.length === 0) break

        for (const emp of rows as any[]) {
          allAffected.push({
            ...emp,
            warehouse_name: emp.warehouses?.name || emp.warehouse,
            bank_name: emp.banks?.name || data.name,
            bank_code: emp.banks?.code || data.code,
          })
        }

        if (rows.length < PAGE_SIZE) break
        from += PAGE_SIZE
      }

      return allAffected
    }, `bank-rename:${data.code}`)
  }

  recordAuditLog({
    request,
    session,
    action: 'UPDATE',
    menu: 'dropdown',
    targetId: data.id,
    targetName: `ธนาคาร ${data.name} (${data.code})`,
    summary: bankNameChanged
      ? `แก้ไขชื่อธนาคาร (${data.code}) จาก "${prevBank?.name}" เป็น "${data.name}" พร้อมซิงค์ข้อมูลพนักงานลง MasterDEMS`
      : `แก้ไขข้อมูลธนาคาร "${data.name}" (${data.code})`,
    meta: { code: data.code, warehouses: data.warehouses, prev_name: prevBank?.name },
  })

  return NextResponse.json({ bank: data })
}

export async function DELETE(request: NextRequest, context: Ctx) {
  const token = request.cookies.get('dems_session')?.value
  const session = token ? await verifySession(token) : null
  if (!session || session.role !== 'super_admin') {
    return NextResponse.json({ error: 'เฉพาะ Super Admin เท่านั้น' }, { status: 403 })
  }

  const { id } = await context.params
  const supabase = createServerSupabaseClient()
  const { data: prevBank } = await supabase.from('banks').select('name, code').eq('id', id).maybeSingle()
  const { error } = await supabase.from('banks').delete().eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  recordAuditLog({
    request,
    session,
    action: 'DELETE',
    menu: 'dropdown',
    targetId: id,
    targetName: prevBank ? `ธนาคาร ${prevBank.name} (${prevBank.code})` : id,
    summary: prevBank ? `ลบธนาคาร "${prevBank.name}" (${prevBank.code})` : `ลบธนาคาร (${id})`,
  })

  return NextResponse.json({ success: true })
}
