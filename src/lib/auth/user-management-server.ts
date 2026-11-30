import type { NextRequest } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'
import { COOKIE_NAME, verifySession } from '@/lib/auth/session'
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
 * ตรวจสอบสิทธิ์ผู้ใช้งานสำหรับ API จัดการผู้ใช้งานแบบ Fail-Closed โดยดึงข้อมูลสดจากฐานข้อมูล
 * เพื่อยืนยัน Role, สถานะบัญชี (is_active), รหัสผ่านล่าสุด และสิทธิ์คลังสินค้าล่าสุดเสมอ
 */
export async function getUserManagementActor(
  request: NextRequest
): Promise<UserManagementActor | null> {
  const token = request.cookies.get(COOKIE_NAME)?.value
  if (!token) return null

  const payload = await verifySession(token)
  if (!payload || !payload.userId) return null

  try {
    const supabase = createServerSupabaseClient()
    const { data: dbUser, error } = await supabase
      .from('users')
      .select('id, name, email, role, warehouses, is_active, password')
      .eq('id', payload.userId)
      .maybeSingle()

    if (error || !dbUser) return null
    if (dbUser.is_active === false) return null

    const currentPwSig = typeof dbUser.password === 'string' ? dbUser.password.slice(-10) : ''
    if (payload.pwSig && currentPwSig && payload.pwSig !== currentPwSig) {
      return null
    }

    const liveSession: AuthSession = {
      userId: dbUser.id,
      name: dbUser.name,
      email: dbUser.email,
      role: dbUser.role,
      warehouses: Array.isArray(dbUser.warehouses) ? dbUser.warehouses : [],
      rememberMe: payload.rememberMe,
      pwSig: currentPwSig || payload.pwSig,
    }

    if (!canAccessUserManagement(liveSession)) {
      return null
    }

    return {
      session: liveSession,
      isSuperAdmin: isSuperAdminSession(liveSession),
      isDelegatedAdmin: isDelegatedUserManager(liveSession),
    }
  } catch {
    return null
  }
}
