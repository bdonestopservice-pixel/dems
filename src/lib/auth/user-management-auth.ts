import type { AuthSession } from '@/types'

/**
 * รายชื่ออีเมลของบัญชี Role Admin ที่ได้รับสิทธิ์พิเศษ
 * ให้สามารถเข้าใช้งานหน้าจัดการผู้ใช้งานเพื่อสร้าง/จัดการบัญชี Admin
 * เฉพาะภายในคลังสินค้าที่ได้รับสิทธิ์จาก Super Admin เท่านั้น
 */
export const DELEGATED_ADMIN_USER_MANAGERS = [
  'kittipong.s@peopleone.co.th',
] as const

type MinimalSession = Pick<AuthSession, 'role' | 'email'> | null | undefined

export function isSuperAdminSession(session?: Pick<AuthSession, 'role'> | null): boolean {
  return session?.role === 'super_admin'
}

export function isDelegatedUserManager(session?: MinimalSession): boolean {
  if (!session || session.role !== 'admin' || typeof session.email !== 'string') {
    return false
  }
  const normalizedEmail = session.email.trim().toLowerCase()
  return (DELEGATED_ADMIN_USER_MANAGERS as readonly string[]).includes(normalizedEmail)
}

export function canAccessUserManagement(session?: MinimalSession): boolean {
  return isSuperAdminSession(session) || isDelegatedUserManager(session)
}

/**
 * Normalize รายการรหัสคลังให้เป็น array ของ string ที่ไม่ซ้ำและไม่เป็นค่าว่าง
 */
export function normalizeWarehousesInput(warehouses: unknown): string[] {
  if (!Array.isArray(warehouses)) return []
  const cleaned = warehouses
    .map((w) => (typeof w === 'string' ? w.trim() : ''))
    .filter((w) => w.length > 0)
  return Array.from(new Set(cleaned))
}

/**
 * ตรวจสอบว่าคลังที่ต้องการกำหนดทั้งหมดอยู่ภายใต้สิทธิ์คลังของผู้ดำเนินการหรือไม่
 */
export function areWarehousesWithinScope(
  requestedWarehouses: string[],
  permittedWarehouses: string[]
): boolean {
  if (requestedWarehouses.length === 0 || permittedWarehouses.length === 0) {
    return false
  }
  const allowedSet = new Set(permittedWarehouses)
  return requestedWarehouses.every((w) => allowedSet.has(w))
}

/**
 * ตรวจสอบว่า Delegated Admin มีสิทธิ์มองเห็น/จัดการบัญชีปลายทางหรือไม่
 * - ต้องเป็น Role 'admin' เท่านั้น (ห้ามเห็น super_admin และ payroll เด็ดขาด)
 * - มองเห็นบัญชีตัวเองได้เสมอ
 * - บัญชี Admin อื่นต้องมีคลังทั้งหมดอยู่ภายใต้คลังที่ผู้ดำเนินการมีสิทธิ์เข้าถึงเท่านั้น
 *   เพื่อป้องกันการเข้าถึงข้อมูล/รหัสผ่านของ Admin ที่ดูแลคลังนอกสิทธิ์
 */
export function canDelegatedAdminManageTarget(
  actorId: string,
  actorWarehouses: string[],
  target: { id: string; role: string; warehouses?: string[] | null }
): boolean {
  if (target.role !== 'admin') return false
  if (target.id === actorId) return true

  const targetWarehouses = Array.isArray(target.warehouses) ? target.warehouses : []
  if (targetWarehouses.length === 0 || actorWarehouses.length === 0) {
    return false
  }

  const allowedSet = new Set(actorWarehouses)
  return targetWarehouses.every((w) => allowedSet.has(w))
}
