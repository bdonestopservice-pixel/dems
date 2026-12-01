import type { NextRequest } from 'next/server'
import {
  COOKIE_NAME,
  verifySessionToken,
  getLiveAuthUser,
  buildVerifiedLiveSession,
} from '@/lib/auth/session'
import {
  canAccessUserManagement,
  isDelegatedUserManager,
  isSuperAdminSession,
} from '@/lib/auth/user-management-auth'
import type { AuthSession } from '@/types'

export interface UserManagementActor {
  session: AuthSession
  isSuperAdmin: boolean
  isDelegatedAdmin: boolean
}

/**
 * ตรวจสอบสิทธิ์ผู้ใช้งานสำหรับ API จัดการผู้ใช้งานแบบ Fail-Closed โดยดึงข้อมูลสดจากฐานข้อมูล (bypassCache)
 * เพื่อยืนยัน Role, สถานะบัญชี (is_active), รหัสผ่านล่าสุด และสิทธิ์คลังสินค้าล่าสุดเสมอ
 */
export async function getUserManagementActor(
  request: NextRequest
): Promise<UserManagementActor | null> {
  const token = request.cookies.get(COOKIE_NAME)?.value
  if (!token) return null

  const payload = await verifySessionToken(token)
  if (!payload || !payload.userId) return null

  const lookup = await getLiveAuthUser(payload.userId, { bypassCache: true })
  const liveSession = buildVerifiedLiveSession(payload, lookup)
  if (!liveSession || !canAccessUserManagement(liveSession)) {
    return null
  }

  return {
    session: liveSession,
    isSuperAdmin: isSuperAdminSession(liveSession),
    isDelegatedAdmin: isDelegatedUserManager(liveSession),
  }
}
