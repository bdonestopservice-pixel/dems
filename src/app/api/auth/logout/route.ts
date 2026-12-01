import { NextRequest, NextResponse } from 'next/server'
import { verifySessionToken, invalidateUserSessionCache, COOKIE_NAME } from '@/lib/auth/session'
import { recordAuditLog } from '@/lib/audit-log'

export async function POST(request: NextRequest) {
  const token = request.cookies.get(COOKIE_NAME)?.value
  const session = token ? await verifySessionToken(token) : null

  if (session) {
    invalidateUserSessionCache(session.userId)
    recordAuditLog({
      request,
      session,
      action: 'LOGOUT',
      menu: 'auth',
      warehouse: session.warehouses?.[0] || null,
      targetId: session.userId,
      targetName: `${session.name} (${session.email})`,
      summary: 'ออกจากระบบ',
    })
  }

  const response = NextResponse.json({ success: true })
  response.cookies.delete(COOKIE_NAME)
  return response
}
