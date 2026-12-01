import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'
import { verifySession } from '@/lib/auth/session'
import { hasWarehouseAccess } from '@/lib/auth/warehouse-auth'
import { recordAuditLog } from '@/lib/audit-log'
import { chunk } from '@/lib/namelist'

function isMissingRpcError(err: any, fnName: string): boolean {
  const code = String(err?.code || '')
  const msg = String(err?.message || '')
  return (
    code === 'PGRST202' ||
    code === '42883' ||
    (msg.includes(fnName) && (msg.includes('Could not find') || msg.includes('does not exist')))
  )
}

// POST /api/plans/[id]/send-namelist
// Sends selected employees from plan roster to daily namelist (atomic & duplicate-safe via RPC)
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const token = request.cookies.get('dems_session')?.value
  const session = token ? await verifySession(token) : null
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params
  const body = await request.json()
  const { employee_ids } = body

  if (!Array.isArray(employee_ids) || employee_ids.length === 0) {
    return NextResponse.json({ error: 'กรุณาเลือกพนักงานที่จะส่งเข้า Namelist' }, { status: 400 })
  }

  const uniqueEmployeeIds = Array.from(
    new Set(
      employee_ids
        .filter((empId: unknown): empId is string => typeof empId === 'string' && empId.trim().length > 0)
        .map((empId) => empId.trim())
    )
  )

  if (uniqueEmployeeIds.length === 0) {
    return NextResponse.json({ error: 'กรุณาเลือกพนักงานที่จะส่งเข้า Namelist' }, { status: 400 })
  }

  const supabase = createServerSupabaseClient()

  // 1. Fetch plan details & check warehouse authorization
  const { data: plan, error: planErr } = await supabase
    .from('plans')
    .select('id, date, warehouse, department_id, shift_id, departments:department_id (name)')
    .eq('id', id)
    .single()

  if (planErr || !plan) {
    return NextResponse.json({ error: 'ไม่พบแพลนนี้' }, { status: 404 })
  }

  const hasAccess = await hasWarehouseAccess(session, plan.warehouse)
  if (!hasAccess) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์จัดการแพลนในคลังนี้' }, { status: 403 })
  }

  const deptName = (plan as any).departments?.name || '—'

  // 2. Primary path: Atomic RPC (prevents concurrent duplicate send 500 errors & URI limits)
  const { data: rpcResult, error: rpcError } = await supabase.rpc('send_plan_to_namelist_atomic', {
    p_plan_id: id,
    p_employee_ids: uniqueEmployeeIds,
    p_created_by: session.userId,
  })

  if (!rpcError && rpcResult && typeof rpcResult === 'object') {
    const res = rpcResult as {
      ok: boolean
      status?: number
      error?: string
      total_selected?: number
      inserted_count?: number
      already_in_namelist_count?: number
    }

    if (!res.ok) {
      return NextResponse.json(
        { error: res.error || 'ไม่สามารถส่งรายชื่อเข้า Namelist ได้' },
        { status: res.status || 400 }
      )
    }

    const totalSelected = Number(res.total_selected ?? uniqueEmployeeIds.length)
    const insertedCount = Number(res.inserted_count ?? 0)
    const alreadyCount = Number(res.already_in_namelist_count ?? Math.max(0, totalSelected - insertedCount))

    recordAuditLog({
      request,
      session,
      action: 'SEND_NAMELIST',
      menu: 'planning',
      warehouse: plan.warehouse,
      targetId: plan.id,
      targetName: `${deptName} · ${plan.date}`,
      summary: `ส่งรายชื่อจากแพลน ${deptName} (${plan.date}) เข้า Namelist จำนวน ${insertedCount} คน (เลือก ${totalSelected} คน)`,
      meta: {
        date: plan.date,
        department: deptName,
        total_selected: totalSelected,
        inserted_count: insertedCount,
        already_in_namelist_count: alreadyCount,
      },
    })

    return NextResponse.json({
      success: true,
      total_selected: totalSelected,
      inserted_count: insertedCount,
      already_in_namelist_count: alreadyCount,
    })
  }

  if (rpcError && !isMissingRpcError(rpcError, 'send_plan_to_namelist_atomic')) {
    console.error('Error in send_plan_to_namelist_atomic RPC:', rpcError)
    return NextResponse.json({ error: rpcError.message }, { status: 500 })
  }

  // 3. Graceful fallback if SQL RPC has not been installed in Supabase yet
  const empCheckAll: any[] = []
  for (const part of chunk(uniqueEmployeeIds, 150)) {
    const { data: empCheck } = await supabase
      .from('employees')
      .select('id, first_name, last_name, note, is_blacklisted')
      .in('id', part)
    if (empCheck) empCheckAll.push(...empCheck)
  }

  const blacklisted = empCheckAll.find((e: any) => {
    if (e.is_blacklisted) return true
    if (e.note && e.note.includes('__BLACKLIST__:')) return true
    return false
  })

  if (blacklisted) {
    return NextResponse.json(
      {
        error: `ไม่สามารถส่งพนักงาน "${blacklisted.first_name} ${blacklisted.last_name}" เข้า Namelist ได้ เนื่องจากติดสถานะแบล็กลิสต์`,
      },
      { status: 400 }
    )
  }

  // Check existing entries in chunks of 150
  const existingEmployeeIds = new Set<string>()
  for (const part of chunk(uniqueEmployeeIds, 150)) {
    let existingQuery = supabase
      .from('namelist')
      .select('employee_id')
      .eq('date', plan.date)
      .in('employee_id', part)
    if (plan.shift_id) existingQuery = existingQuery.eq('shift_id', plan.shift_id)
    const { data: existingNamelist, error: checkErr } = await existingQuery
    if (checkErr) {
      console.error('Error checking existing namelist entries:', checkErr)
    }
    for (const n of existingNamelist || []) {
      existingEmployeeIds.add((n as any).employee_id)
    }
  }

  const newEmployeesToInsert = uniqueEmployeeIds.filter((empId) => !existingEmployeeIds.has(empId))
  let insertedCount = 0

  if (newEmployeesToInsert.length > 0) {
    const namelistRows = newEmployeesToInsert.map((empId) => ({
      date: plan.date,
      employee_id: empId,
      department_id: plan.department_id,
      shift_id: plan.shift_id,
      work_status: null,
      oa_status: '-',
      created_by: session.userId,
    }))

    // Duplicate-safe upsert when shift_id is present; ignore 23505 race collisions cleanly
    const insertRes = plan.shift_id
      ? await supabase
          .from('namelist')
          .upsert(namelistRows, { onConflict: 'date,employee_id,shift_id', ignoreDuplicates: true })
          .select('employee_id')
      : await supabase.from('namelist').insert(namelistRows).select('employee_id')

    if (insertRes.error) {
      if (insertRes.error.code === '23505') {
        // Concurrent request inserted some/all rows right before us — treat remaining as already inserted
        insertedCount = 0
      } else {
        console.error('Error inserting into namelist:', insertRes.error)
        return NextResponse.json({ error: insertRes.error.message }, { status: 500 })
      }
    } else {
      insertedCount = insertRes.data?.length ?? newEmployeesToInsert.length
    }
  }

  // Update plan_employees in chunks of 150
  for (const part of chunk(uniqueEmployeeIds, 150)) {
    const { error: updateErr } = await supabase
      .from('plan_employees')
      .update({ sent_to_namelist: true })
      .eq('plan_id', id)
      .in('employee_id', part)
    if (updateErr) {
      console.error('Error updating plan_employees sent_to_namelist flag:', updateErr)
    }
  }

  const alreadyCount = Math.max(0, uniqueEmployeeIds.length - insertedCount)

  recordAuditLog({
    request,
    session,
    action: 'SEND_NAMELIST',
    menu: 'planning',
    warehouse: plan.warehouse,
    targetId: plan.id,
    targetName: `${deptName} · ${plan.date}`,
    summary: `ส่งรายชื่อจากแพลน ${deptName} (${plan.date}) เข้า Namelist จำนวน ${insertedCount} คน (เลือก ${uniqueEmployeeIds.length} คน)`,
    meta: {
      date: plan.date,
      department: deptName,
      total_selected: uniqueEmployeeIds.length,
      inserted_count: insertedCount,
      already_in_namelist_count: alreadyCount,
    },
  })

  return NextResponse.json({
    success: true,
    total_selected: uniqueEmployeeIds.length,
    inserted_count: insertedCount,
    already_in_namelist_count: alreadyCount,
  })
}
