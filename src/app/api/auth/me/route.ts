import { NextRequest, NextResponse } from 'next/server'
import {
  verifySessionToken,
  getLiveAuthUser,
  invalidateUserSessionCache,
  COOKIE_NAME,
} from '@/lib/auth/session'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export async function GET(request: NextRequest) {
  const token = request.cookies.get(COOKIE_NAME)?.value
  if (!token) {
    return NextResponse.json({ user: null }, { status: 401 })
  }

  const session = await verifySessionToken(token)
  if (!session || !session.userId) {
    const res = NextResponse.json({ user: null }, { status: 401 })
    res.cookies.delete(COOKIE_NAME)
    return res
  }

  const lookup = await getLiveAuthUser(session.userId, { bypassCache: true })

  if (lookup.status === 'not_found') {
    invalidateUserSessionCache(session.userId)
    const res = NextResponse.json({ user: null, error: 'ไม่พบบัญชีผู้ใช้งาน' }, { status: 401 })
    res.cookies.delete(COOKIE_NAME)
    return res
  }

  if (lookup.status === 'error') {
    return NextResponse.json(
      { user: null, error: 'ไม่สามารถตรวจสอบสิทธิ์ชั่วคราว กรุณาลองใหม่' },
      {
        status: 503,
        headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
      }
    )
  }

  const dbUser = lookup.user

  if (!dbUser.is_active) {
    invalidateUserSessionCache(session.userId)
    const res = NextResponse.json({ user: null, error: 'บัญชีถูกปิดใช้งาน' }, { status: 401 })
    res.cookies.delete(COOKIE_NAME)
    return res
  }

  // หากรหัสผ่านถูกเปลี่ยนแปลง ให้บังคับ logout ทันที
  if (session.pwSig && dbUser.pwSig && session.pwSig !== dbUser.pwSig) {
    invalidateUserSessionCache(session.userId)
    const res = NextResponse.json(
      { user: null, error: 'รหัสผ่านถูกเปลี่ยนแปลง กรุณาเข้าสู่ระบบใหม่' },
      { status: 401 }
    )
    res.cookies.delete(COOKIE_NAME)
    return res
  }

  return NextResponse.json(
    {
      user: {
        userId: dbUser.id,
        name: dbUser.name || session.name,
        email: dbUser.email || session.email,
        role: dbUser.role,
        warehouses: dbUser.warehouses,
        rememberMe: session.rememberMe,
        pwSig: dbUser.pwSig || session.pwSig,
      },
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    }
  )
}
