import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'
import { verifySession } from '@/lib/auth/session'
import { hasWarehouseAccess } from '@/lib/auth/warehouse-auth'
import { recordAuditLog } from '@/lib/audit-log'
import { chunk } from '@/lib/namelist'

const MAX_PLAN_EMPLOYEES = 500

function isMissingRpcError(err: any, fnName: string): boolean {
  const code = String(err?.code || '')
  const msg = String(err?.message || '')
  return (
    code === 'PGRST202' ||
    code === '42883' ||
    (msg.includes(fnName) && (msg.includes('Could not find') || msg.includes('does not exist')))
  )
}

// POST /api/plans/[id]/roster
// Adds selected employees to plan roster (atomic row-locked quota enforcement via PostgreSQL RPC)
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
    return NextResponse.json({ error: 'กรุณาเลือกพนักงานอย่างน้อย 1 คน' }, { status: 400 })
  }

  const uniqueEmployeeIds = Array.from(
    new Set(
      employee_ids
        .filter((empId: unknown): empId is string => typeof empId === 'string' && empId.trim().length > 0)
        .map((empId) => empId.trim())
    )
  )

  if (uniqueEmployeeIds.length === 0) {
    return NextResponse.json({ error: 'กรุณาเลือกพนักงานอย่างน้อย 1 คน' }, { status: 400 })
  }

  const supabase = createServerSupabaseClient()

  // 1. Check plan existence and warehouse authorization
  const { data: plan, error: planErr } = await supabase
    .from('plans')
    .select('id, date, warehouse, required_count, departments:department_id (name)')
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

  // 2. Primary path: Atomic Row-Locked RPC (prevents concurrent quota overruns & URI limits)
  const { data: rpcResult, error: rpcError } = await supabase.rpc('add_plan_employees_atomic', {
    p_plan_id: id,
    p_employee_ids: uniqueEmployeeIds,
    p_max_limit: MAX_PLAN_EMPLOYEES,
  })

  if (!rpcError && rpcResult && typeof rpcResult === 'object') {
    const res = rpcResult as {
      ok: boolean
      status?: number
      error?: string
      added_count?: number
      added_ids?: string[]
      message?: string
    }

    if (!res.ok) {
      return NextResponse.json(
        { error: res.error || 'ไม่สามารถเพิ่มพนักงานเข้าแพลนได้' },
        { status: res.status || 400 }
      )
    }

    const addedCount = Number(res.added_count || 0)
    if (addedCount === 0) {
      return NextResponse.json({
        success: true,
        added_count: 0,
        message: res.message || 'พนักงานที่เลือกอยู่ในแพลนนี้อยู่แล้ว',
      })
    }

    // Fetch up to 5 sample employee names for Audit Log
    const sampleIds = Array.isArray(res.added_ids)
      ? res.added_ids.slice(0, 5)
      : uniqueEmployeeIds.slice(0, 5)
    let addedNames: string[] = []
    if (sampleIds.length > 0) {
      const { data: sampleEmps } = await supabase
        .from('employees')
        .select('first_name, last_name')
        .in('id', sampleIds)
      addedNames = (sampleEmps || []).map((e: any) => `${e.first_name} ${e.last_name}`.trim())
    }

    recordAuditLog({
      request,
      session,
      action: 'UPDATE',
      menu: 'planning',
      warehouse: plan.warehouse,
      targetId: plan.id,
      targetName: `${deptName} · ${plan.date}`,
      summary: `เพิ่มพนักงานเข้าแพลน ${deptName} (${plan.date}) จำนวน ${addedCount} คน`,
      meta: {
        added_count: addedCount,
        date: plan.date,
        department: deptName,
        sample_employees: addedNames,
      },
    })

    return NextResponse.json({
      success: true,
      added_count: addedCount,
    })
  }

  // If RPC failed for an unexpected reason (not missing RPC), return error
  if (rpcError && !isMissingRpcError(rpcError, 'add_plan_employees_atomic')) {
    console.error('Error in add_plan_employees_atomic RPC:', rpcError)
    return NextResponse.json({ error: rpcError.message }, { status: 500 })
  }

  // 3. Graceful fallback if SQL RPC has not been installed in Supabase yet
  const { data: existingRows, error: existingErr } = await supabase
    .from('plan_employees')
    .select('employee_id')
    .eq('plan_id', id)

  if (existingErr) {
    return NextResponse.json({ error: existingErr.message }, { status: 500 })
  }

  const existingSet = new Set((existingRows || []).map((e: any) => e.employee_id))
  const toAdd = uniqueEmployeeIds.filter((empId) => !existingSet.has(empId))

  if (toAdd.length === 0) {
    return NextResponse.json({
      success: true,
      added_count: 0,
      message: 'พนักงานที่เลือกอยู่ในแพลนนี้อยู่แล้ว',
    })
  }

  // Check blacklist in safe chunks of 150 (prevents PostgREST URI Too Long for 500 UUIDs)
  const empCheckAll: any[] = []
  for (const part of chunk(toAdd, 150)) {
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
        error: `ไม่สามารถเพิ่มพนักงาน "${blacklisted.first_name} ${blacklisted.last_name}" ลงในแพลนได้ เนื่องจากติดสถานะแบล็กลิสต์`,
      },
      { status: 400 }
    )
  }

  const requiredCount = typeof plan.required_count === 'number' ? plan.required_count : 0
  const effectiveLimit = requiredCount > 0 ? Math.min(requiredCount, MAX_PLAN_EMPLOYEES) : MAX_PLAN_EMPLOYEES
  const currentCount = existingSet.size
  const availableSlots = Math.max(0, effectiveLimit - currentCount)

  if (currentCount >= MAX_PLAN_EMPLOYEES) {
    return NextResponse.json(
      {
        error: `แพลนนี้มีพนักงานครบตามขีดจำกัดสูงสุดแล้ว (${currentCount}/${MAX_PLAN_EMPLOYEES} คน) ไม่สามารถเพิ่มพนักงานได้อีก`,
      },
      { status: 400 }
    )
  }

  if (currentCount + toAdd.length > MAX_PLAN_EMPLOYEES) {
    const slotsLeftTo500 = Math.max(0, MAX_PLAN_EMPLOYEES - currentCount)
    return NextResponse.json(
      {
        error: `ไม่สามารถเพิ่มพนักงานเกิน ${MAX_PLAN_EMPLOYEES} คนต่อหนึ่งแพลนได้ (ปัจจุบันมี ${currentCount} คน สามารถเพิ่มได้อีกไม่เกิน ${slotsLeftTo500} คน แต่เลือกมา ${toAdd.length} คน)`,
      },
      { status: 400 }
    )
  }

  if (requiredCount > 0) {
    if (currentCount >= requiredCount) {
      return NextResponse.json(
        {
          error: `แพลนนี้มีพนักงานครบตามจำนวนที่กำหนดแล้ว (${currentCount}/${requiredCount} คน) ไม่สามารถเพิ่มพนักงานได้อีก`,
        },
        { status: 400 }
      )
    }

    if (currentCount + toAdd.length > requiredCount) {
      return NextResponse.json(
        {
          error: `ไม่สามารถเพิ่มพนักงานเกินจำนวนที่แพลนกำหนดได้ (แพลนต้องการ ${requiredCount} คน ปัจจุบันมี ${currentCount} คน สามารถเพิ่มได้อีกไม่เกิน ${availableSlots} คน แต่เลือกมา ${toAdd.length} คน)`,
        },
        { status: 400 }
      )
    }
  }

  const rows = toAdd.map((empId) => ({
    plan_id: id,
    employee_id: empId,
    sent_to_namelist: false,
  }))

  const { data, error } = await supabase
    .from('plan_employees')
    .upsert(rows, { onConflict: 'plan_id,employee_id', ignoreDuplicates: true })
    .select()

  if (error) {
    console.error('Error adding employees to plan roster:', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  const addedCount = data?.length || 0
  const addedNames = empCheckAll.slice(0, 5).map((e: any) => `${e.first_name} ${e.last_name}`)
  recordAuditLog({
    request,
    session,
    action: 'UPDATE',
    menu: 'planning',
    warehouse: plan.warehouse,
    targetId: plan.id,
    targetName: `${deptName} · ${plan.date}`,
    summary: `เพิ่มพนักงานเข้าแพลน ${deptName} (${plan.date}) จำนวน ${addedCount} คน`,
    meta: {
      added_count: addedCount,
      date: plan.date,
      department: deptName,
      sample_employees: addedNames,
    },
  })

  return NextResponse.json({
    success: true,
    added_count: addedCount,
  })
}

// DELETE /api/plans/[id]/roster
// Removes an employee from this plan's roster
// (Crucial: only removes from plan_employees, NOT from global employees table!)
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const token = request.cookies.get('dems_session')?.value
  const session = token ? await verifySession(token) : null
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params
  const { searchParams } = request.nextUrl
  const employeeId = searchParams.get('employee_id')

  if (!employeeId) {
    return NextResponse.json({ error: 'employee_id is required' }, { status: 400 })
  }

  const supabase = createServerSupabaseClient()

  // Check plan warehouse permission & fetch employee display name in parallel
  const [{ data: plan, error: planErr }, { data: removedEmp }] = await Promise.all([
    supabase
      .from('plans')
      .select('id, date, warehouse, departments:department_id (name)')
      .eq('id', id)
      .single(),
    supabase.from('employees').select('po_id, first_name, last_name').eq('id', employeeId).maybeSingle(),
  ])

  if (planErr || !plan) {
    return NextResponse.json({ error: 'ไม่พบแพลนนี้' }, { status: 404 })
  }

  const hasAccess = await hasWarehouseAccess(session, plan.warehouse)
  if (!hasAccess) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์จัดการแพลนในคลังนี้' }, { status: 403 })
  }

  // Delete from plan_employees only
  const { error } = await supabase
    .from('plan_employees')
    .delete()
    .eq('plan_id', id)
    .eq('employee_id', employeeId)

  if (error) {
    console.error('Error removing employee from plan:', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  const empName = removedEmp ? `${removedEmp.po_id || '-'} ${removedEmp.first_name} ${removedEmp.last_name}`.trim() : employeeId
  const deptName = (plan as any).departments?.name || '—'
  recordAuditLog({
    request,
    session,
    action: 'DELETE',
    menu: 'planning',
    warehouse: plan.warehouse,
    targetId: plan.id,
    targetName: empName,
    summary: `นำพนักงาน ${empName} ออกจากแพลน ${deptName} (${plan.date})`,
    meta: { plan_id: plan.id, employee_id: employeeId, date: plan.date, department: deptName },
  })

  return NextResponse.json({ success: true })
}
