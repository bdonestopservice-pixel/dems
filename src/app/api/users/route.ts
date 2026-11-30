import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'
import { recordAuditLog } from '@/lib/audit-log'
import {
  areWarehousesWithinScope,
  canDelegatedAdminManageTarget,
  normalizeWarehousesInput,
} from '@/lib/auth/user-management-auth'
import { getUserManagementActor } from '@/lib/auth/user-management-server'
import bcrypt from 'bcryptjs'

export const dynamic = 'force-dynamic'
export const revalidate = 0

// GET /api/users — List users (super_admin sees all; delegated admin sees only admin users in permitted warehouses)
export async function GET(request: NextRequest) {
  const actor = await getUserManagementActor(request)
  if (!actor) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์เข้าถึง' }, { status: 403 })
  }

  const supabase = createServerSupabaseClient()
  let query = supabase
    .from('users')
    .select('id, name, email, role, warehouses, is_active, plain_password, created_at')
    .order('created_at', { ascending: true })

  // Delegated admin must never receive super_admin or payroll records
  if (actor.isDelegatedAdmin) {
    query = query.eq('role', 'admin')
  }

  const { data, error } = await query

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const users = actor.isDelegatedAdmin
    ? (data || []).filter((u) =>
        canDelegatedAdminManageTarget(actor.session.userId, actor.session.warehouses, u)
      )
    : data || []

  return NextResponse.json(
    { users },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    }
  )
}

// POST /api/users — Create new user
export async function POST(request: NextRequest) {
  const actor = await getUserManagementActor(request)
  if (!actor) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์เข้าถึง' }, { status: 403 })
  }

  const body = await request.json()
  const trimmedName = typeof body.name === 'string' ? body.name.trim() : ''
  const trimmedEmail = typeof body.email === 'string' ? body.email.trim() : ''
  const password = typeof body.password === 'string' ? body.password : ''
  const requestedRole = actor.isDelegatedAdmin ? (body.role ?? 'admin') : body.role
  const normalizedWarehouses = normalizeWarehousesInput(body.warehouses)

  if (!trimmedName || !trimmedEmail || !password || !requestedRole) {
    return NextResponse.json({ error: 'กรุณากรอกข้อมูลให้ครบถ้วน' }, { status: 400 })
  }

  if (actor.isDelegatedAdmin) {
    if (requestedRole !== 'admin') {
      return NextResponse.json(
        { error: 'คุณสามารถสร้างได้เฉพาะบัญชี Admin เท่านั้น' },
        { status: 403 }
      )
    }

    if (actor.session.warehouses.length === 0) {
      return NextResponse.json(
        { error: 'คุณยังไม่ได้รับสิทธิ์เข้าถึงคลังสินค้าใดๆ กรุณาติดต่อผู้ดูแลระบบ' },
        { status: 403 }
      )
    }

    if (normalizedWarehouses.length === 0) {
      return NextResponse.json(
        { error: 'กรุณาเลือกคลัง/สาขาอย่างน้อย 1 คลัง' },
        { status: 400 }
      )
    }

    if (!areWarehousesWithinScope(normalizedWarehouses, actor.session.warehouses)) {
      return NextResponse.json(
        { error: 'คุณสามารถกำหนดได้เฉพาะคลังสินค้าที่คุณมีสิทธิ์เข้าถึงเท่านั้น' },
        { status: 403 }
      )
    }
  } else if (!['admin', 'payroll'].includes(requestedRole)) {
    return NextResponse.json({ error: 'Role ไม่ถูกต้อง' }, { status: 400 })
  }

  const supabase = createServerSupabaseClient()

  // Check duplicate email (case-insensitive exact match)
  const escapedEmail = trimmedEmail.replace(/[\\%_]/g, '\\$&')
  const { data: existing } = await supabase
    .from('users')
    .select('id')
    .ilike('email', escapedEmail)
    .limit(1)
    .maybeSingle()

  if (existing) {
    return NextResponse.json({ error: 'อีเมลนี้มีในระบบแล้ว' }, { status: 409 })
  }

  const hashedPassword = await bcrypt.hash(password, 12)

  const { data, error } = await supabase
    .from('users')
    .insert({
      name: trimmedName,
      email: trimmedEmail,
      password: hashedPassword,
      plain_password: password,
      role: requestedRole,
      warehouses: normalizedWarehouses,
    })
    .select('id, name, email, role, warehouses, is_active, plain_password, created_at')
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  recordAuditLog({
    request,
    session: actor.session,
    action: 'CREATE',
    menu: 'users',
    warehouse: normalizedWarehouses.length === 1 ? normalizedWarehouses[0] : null,
    targetId: data.id,
    targetName: `${data.name} (${data.email})`,
    summary: `สร้างบัญชีผู้ใช้งานใหม่ ${data.name} (${data.email}) Role: ${data.role}`,
    meta: { role: data.role, warehouses: data.warehouses },
  })

  return NextResponse.json({ user: data }, { status: 201 })
}
