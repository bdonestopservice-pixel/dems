import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'
import { recordAuditLog, buildFieldChanges } from '@/lib/audit-log'
import {
  areWarehousesWithinScope,
  canDelegatedAdminManageTarget,
  normalizeWarehousesInput,
} from '@/lib/auth/user-management-auth'
import { getUserManagementActor } from '@/lib/auth/user-management-server'
import { invalidateUserSessionCache } from '@/lib/auth/session'
import { clearLoginRateLimit } from '@/lib/auth/login-rate-limit'
import bcrypt from 'bcryptjs'

export const dynamic = 'force-dynamic'
export const revalidate = 0

type RouteContext = {
  params: Promise<{ id: string }>
}

function areSameWarehouseSets(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const setB = new Set(b)
  return a.every((w) => setB.has(w))
}

// GET /api/users/[id]
export async function GET(request: NextRequest, context: RouteContext) {
  const actor = await getUserManagementActor(request)
  if (!actor) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์เข้าถึง' }, { status: 403 })
  }

  const { id } = await context.params
  if (!id) {
    return NextResponse.json({ error: 'ไม่พบ ID ผู้ใช้งาน' }, { status: 400 })
  }

  const supabase = createServerSupabaseClient()
  const { data, error } = await supabase
    .from('users')
    .select('id, name, email, role, warehouses, is_active, plain_password, created_at')
    .eq('id', id)
    .maybeSingle()

  if (error || !data) {
    return NextResponse.json({ error: 'ไม่พบผู้ใช้งาน' }, { status: 404 })
  }

  if (
    actor.isDelegatedAdmin &&
    !canDelegatedAdminManageTarget(actor.session.userId, actor.session.warehouses, data)
  ) {
    return NextResponse.json({ error: 'ไม่พบผู้ใช้งาน' }, { status: 404 })
  }

  return NextResponse.json(
    { user: data },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    }
  )
}

// PATCH /api/users/[id] — Update user
export async function PATCH(request: NextRequest, context: RouteContext) {
  const actor = await getUserManagementActor(request)
  if (!actor) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์เข้าถึง' }, { status: 403 })
  }

  const { id } = await context.params
  if (!id) {
    return NextResponse.json({ error: 'ไม่พบ ID ผู้ใช้งาน' }, { status: 400 })
  }

  const body = await request.json()
  const supabase = createServerSupabaseClient()

  // Cannot change own role to something else or deactivate own account
  if (id === actor.session.userId && body.role !== undefined && body.role !== actor.session.role) {
    return NextResponse.json({ error: 'ไม่สามารถแก้ไข Role ของตัวเองได้' }, { status: 400 })
  }
  if (id === actor.session.userId && body.is_active === false) {
    return NextResponse.json({ error: 'ไม่สามารถปิดใช้งานบัญชีของตัวเองได้' }, { status: 400 })
  }

  const { data: prevUser } = await supabase
    .from('users')
    .select('id, name, email, role, warehouses, is_active')
    .eq('id', id)
    .maybeSingle()

  if (!prevUser) {
    return NextResponse.json({ error: 'ไม่พบผู้ใช้งาน' }, { status: 404 })
  }

  const isEditingSelf = id === actor.session.userId

  if (actor.isDelegatedAdmin) {
    // Must only manage admin users within own permitted warehouses
    if (!canDelegatedAdminManageTarget(actor.session.userId, actor.session.warehouses, prevUser)) {
      return NextResponse.json({ error: 'ไม่พบผู้ใช้งาน' }, { status: 404 })
    }

    if (body.role !== undefined && body.role !== 'admin') {
      return NextResponse.json(
        { error: 'คุณสามารถกำหนดสิทธิ์ได้เฉพาะ Admin เท่านั้น' },
        { status: 403 }
      )
    }

    if (
      body.email !== undefined &&
      String(body.email).trim().toLowerCase() !== prevUser.email.trim().toLowerCase()
    ) {
      return NextResponse.json({ error: 'ไม่สามารถเปลี่ยนอีเมลผู้ใช้งานได้' }, { status: 400 })
    }

    if (body.warehouses !== undefined) {
      const requestedWarehouses = normalizeWarehousesInput(body.warehouses)
      const prevWarehouses = normalizeWarehousesInput(prevUser.warehouses)

      if (isEditingSelf) {
        if (!areSameWarehouseSets(requestedWarehouses, prevWarehouses)) {
          return NextResponse.json(
            { error: 'ไม่สามารถแก้ไขสิทธิ์คลังสินค้าของตัวเองได้' },
            { status: 403 }
          )
        }
      } else {
        if (requestedWarehouses.length === 0) {
          return NextResponse.json(
            { error: 'กรุณาเลือกคลัง/สาขาอย่างน้อย 1 คลัง' },
            { status: 400 }
          )
        }
        if (!areWarehousesWithinScope(requestedWarehouses, actor.session.warehouses)) {
          return NextResponse.json(
            { error: 'คุณสามารถกำหนดได้เฉพาะคลังสินค้าที่คุณมีสิทธิ์เข้าถึงเท่านั้น' },
            { status: 403 }
          )
        }
      }
    }
  } else if (
    prevUser.role !== 'super_admin' &&
    body.role !== undefined &&
    !['admin', 'payroll'].includes(body.role)
  ) {
    return NextResponse.json({ error: 'Role ไม่ถูกต้อง' }, { status: 400 })
  }

  const updateData: Record<string, unknown> = { updated_at: new Date().toISOString() }

  if (body.name !== undefined) {
    const trimmedName = typeof body.name === 'string' ? body.name.trim() : ''
    if (!trimmedName) {
      return NextResponse.json({ error: 'กรุณากรอกชื่อ-นามสกุล' }, { status: 400 })
    }
    updateData.name = trimmedName
  }

  if (actor.isSuperAdmin && body.email !== undefined) {
    const trimmedEmail = typeof body.email === 'string' ? body.email.trim() : ''
    if (trimmedEmail) updateData.email = trimmedEmail
  }

  if (actor.isSuperAdmin && body.role !== undefined) {
    updateData.role = body.role
  }

  if (body.warehouses !== undefined && !(actor.isDelegatedAdmin && isEditingSelf)) {
    updateData.warehouses = normalizeWarehousesInput(body.warehouses)
  }

  if (body.is_active !== undefined) {
    updateData.is_active = Boolean(body.is_active)
  }

  const passwordChanged = typeof body.password === 'string' && body.password !== ''
  if (passwordChanged) {
    updateData.password = await bcrypt.hash(body.password, 12)
    updateData.plain_password = body.password
  }

  const { data, error } = await supabase
    .from('users')
    .update(updateData)
    .eq('id', id)
    .select('id, name, email, role, warehouses, is_active, plain_password, created_at')
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // ล้างแคชสิทธิ์ของผู้ใช้ทันทีเพื่อให้การเปลี่ยนรหัส/ปิดบัญชี/ปรับคลังมีผลทันทีใน 0ms
  invalidateUserSessionCache(id)
  // หากมีการรีเซ็ตรหัสผ่านหรือเปิดใช้งานบัญชี ให้ปลดล็อก Login Rate Limit ของอีเมลนี้ทันที
  if (passwordChanged || body.is_active === true) {
    clearLoginRateLimit(data.email)
  }

  const userChanges = buildFieldChanges(prevUser, data, [
    { key: 'name', label: 'ชื่อผู้ใช้งาน' },
    { key: 'email', label: 'อีเมล' },
    { key: 'role', label: 'Role' },
    { key: 'warehouses', label: 'สิทธิ์คลังสินค้า' },
    { key: 'is_active', label: 'สถานะบัญชี' },
  ])
  if (passwordChanged) {
    userChanges.push({
      field: 'password',
      label: 'รหัสผ่าน',
      before: '••••••••',
      after: 'เปลี่ยนรหัสผ่านใหม่',
    })
  }

  recordAuditLog({
    request,
    session: actor.session,
    action: 'UPDATE',
    menu: 'users',
    warehouse: Array.isArray(data.warehouses) && data.warehouses.length === 1 ? data.warehouses[0] : null,
    targetId: data.id,
    targetName: `${data.name} (${data.email})`,
    summary:
      userChanges.length > 0
        ? `แก้ไขบัญชีผู้ใช้งาน ${data.name} (${userChanges.map((c) => c.label).join(', ')})`
        : `อัปเดตบัญชีผู้ใช้งาน ${data.name}`,
    changes: userChanges,
  })

  return NextResponse.json({ user: data })
}

// DELETE /api/users/[id] — Super Admin can delete admin/payroll; delegated admin can delete other admins in permitted warehouses
export async function DELETE(request: NextRequest, context: RouteContext) {
  const actor = await getUserManagementActor(request)
  if (!actor) {
    return NextResponse.json({ error: 'ไม่มีสิทธิ์เข้าถึง' }, { status: 403 })
  }

  const { id } = await context.params
  if (!id) {
    return NextResponse.json({ error: 'ไม่พบ ID ผู้ใช้งาน' }, { status: 400 })
  }

  if (id === actor.session.userId) {
    return NextResponse.json({ error: 'ไม่สามารถลบบัญชีของตัวเองได้' }, { status: 400 })
  }

  const supabase = createServerSupabaseClient()

  // Check target user role & scope
  const { data: target } = await supabase
    .from('users')
    .select('id, name, email, role, warehouses')
    .eq('id', id)
    .maybeSingle()

  if (!target) {
    return NextResponse.json({ error: 'ไม่พบผู้ใช้งาน' }, { status: 404 })
  }

  if (
    actor.isDelegatedAdmin &&
    !canDelegatedAdminManageTarget(actor.session.userId, actor.session.warehouses, target)
  ) {
    return NextResponse.json({ error: 'ไม่พบผู้ใช้งาน' }, { status: 404 })
  }

  if (target.role === 'super_admin') {
    return NextResponse.json({ error: 'ไม่สามารถลบบัญชี Super Admin ได้' }, { status: 400 })
  }

  const { error } = await supabase.from('users').delete().eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  invalidateUserSessionCache(id)

  recordAuditLog({
    request,
    session: actor.session,
    action: 'DELETE',
    menu: 'users',
    warehouse: Array.isArray(target.warehouses) && target.warehouses.length === 1 ? target.warehouses[0] : null,
    targetId: target.id,
    targetName: `${target.name} (${target.email})`,
    summary: `ลบบัญชีผู้ใช้งาน ${target.name} (${target.email}) Role: ${target.role}`,
    meta: { role: target.role, warehouses: target.warehouses },
  })

  return NextResponse.json({ success: true })
}
