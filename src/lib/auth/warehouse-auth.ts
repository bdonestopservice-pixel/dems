import { getLiveAuthUser } from '@/lib/auth/session'
import type { AuthSession } from '@/types'

/**
 * ตรวจสอบสิทธิ์การเข้าถึงคลังสินค้าจากข้อมูลล่าสุดในฐานข้อมูลเสมอ (Fail-Closed)
 * ใช้แคช 5 วินาทีร่วมกับ verifySession() ทำให้แทบไม่เพิ่มภาระ DB แต่ตัดสิทธิ์คลังที่ถูกถอดได้ทันที
 */
export async function hasWarehouseAccess(
  session: AuthSession,
  warehouse: string
): Promise<boolean> {
  if (!session?.userId || !warehouse) return false

  const lookup = await getLiveAuthUser(session.userId)
  if (lookup.status !== 'found' || !lookup.user.is_active) {
    return false
  }

  if (lookup.user.role === 'super_admin') return true
  return lookup.user.warehouses.includes(warehouse)
}

/**
 * ดึงรายชื่อคลังสินค้าล่าสุดที่ผู้ใช้งานมีสิทธิ์เข้าถึงจากฐานข้อมูล (ไม่เชื่อค่าเก่าใน JWT Cookie)
 * ใช้แคช 5 วินาทีร่วมกับ verifySession() จึงเป็น 0ms เมื่อเรียกต่อจาก verifySession()
 */
export async function getLiveUserWarehouses(
  session: AuthSession
): Promise<string[]> {
  if (!session?.userId) return []

  const lookup = await getLiveAuthUser(session.userId)
  if (lookup.status !== 'found' || !lookup.user.is_active) {
    return []
  }

  return lookup.user.warehouses
}
