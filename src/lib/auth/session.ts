import { cache } from 'react'
import { SignJWT, jwtVerify } from 'jose'
import { cookies } from 'next/headers'
import type { AuthSession, Role } from '@/types'
import { createServerSupabaseClient } from '@/lib/supabase/server'

const SECRET = new TextEncoder().encode(
  process.env.JWT_SECRET || 'dems-fallback-secret-change-in-production'
)

export const COOKIE_NAME = 'dems_session'

export interface LiveDbUser {
  id: string
  name: string
  email: string
  role: Role
  warehouses: string[]
  is_active: boolean
  pwSig: string
}

type LiveUserLookupResult =
  | { status: 'found'; user: LiveDbUser }
  | { status: 'not_found' }
  | { status: 'error' }

const LIVE_USER_CACHE_TTL_MS = 5 * 1000 // 5 วินาที — เร็วระดับ 0ms เมื่อมีหลาย API พร้อมกัน แต่ตัดสิทธิ์ได้ทันทีภายใน <= 5 วินาที
const MAX_CACHE_ENTRIES = 500

const liveUserCache = new Map<string, { result: Exclude<LiveUserLookupResult, { status: 'error' }>; expiresAt: number }>()
const inFlightLookups = new Map<string, Promise<LiveUserLookupResult>>()

/**
 * ล้างแคชสิทธิ์ของผู้ใช้งานคนนี้ทันที (เรียกเมื่อมีการแก้ไข/ปิดใช้งาน/ลบผู้ใช้ หรือ Logout)
 */
export function invalidateUserSessionCache(userId?: string | null) {
  if (!userId) return
  liveUserCache.delete(userId)
}

function pruneExpiredCacheIfNeeded(now: number) {
  if (liveUserCache.size < MAX_CACHE_ENTRIES) return
  for (const [k, v] of liveUserCache.entries()) {
    if (v.expiresAt <= now) liveUserCache.delete(k)
  }
  if (liveUserCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = liveUserCache.keys().next().value
    if (oldestKey) liveUserCache.delete(oldestKey)
  }
}

/**
 * ดึงข้อมูลสถานะบัญชี/Role/สิทธิ์คลังล่าสุดจากฐานข้อมูล พร้อม Short-TTL Cache (5s) และ In-Flight Deduplication
 * - กรณีหน้าเว็บยิง 4-5 API พร้อมกัน จะ Query ตาราง users เพียง 1 ครั้งแล้วแชร์ผลลัพธ์ร่วมกัน
 * - หาก bypassCache = true จะ Query ฐานข้อมูลสดโดยตรง (ใช้ใน getSession, /api/auth/me, /api/users)
 */
export async function getLiveAuthUser(
  userId: string,
  options?: { bypassCache?: boolean }
): Promise<LiveUserLookupResult> {
  if (!userId) return { status: 'not_found' }

  const now = Date.now()
  if (!options?.bypassCache) {
    const cached = liveUserCache.get(userId)
    if (cached && cached.expiresAt > now) {
      return cached.result
    }
    const existingFlight = inFlightLookups.get(userId)
    if (existingFlight) {
      return existingFlight
    }
  }

  const lookupPromise = (async (): Promise<LiveUserLookupResult> => {
    try {
      const supabase = createServerSupabaseClient()
      const { data: dbUser, error } = await supabase
        .from('users')
        .select('id, name, email, role, warehouses, is_active, password')
        .eq('id', userId)
        .maybeSingle()

      if (error) {
        return { status: 'error' }
      }

      if (!dbUser) {
        const res: LiveUserLookupResult = { status: 'not_found' }
        pruneExpiredCacheIfNeeded(Date.now())
        liveUserCache.set(userId, { result: res, expiresAt: Date.now() + LIVE_USER_CACHE_TTL_MS })
        return res
      }

      const pwSig = typeof dbUser.password === 'string' ? dbUser.password.slice(-10) : ''
      const liveUser: LiveDbUser = {
        id: dbUser.id,
        name: dbUser.name,
        email: dbUser.email,
        role: dbUser.role as Role,
        warehouses: Array.isArray(dbUser.warehouses) ? dbUser.warehouses : [],
        is_active: dbUser.is_active !== false,
        pwSig,
      }

      const res: LiveUserLookupResult = { status: 'found', user: liveUser }
      pruneExpiredCacheIfNeeded(Date.now())
      liveUserCache.set(userId, { result: res, expiresAt: Date.now() + LIVE_USER_CACHE_TTL_MS })
      return res
    } catch {
      return { status: 'error' }
    } finally {
      inFlightLookups.delete(userId)
    }
  })()

  if (!options?.bypassCache) {
    inFlightLookups.set(userId, lookupPromise)
  }

  return lookupPromise
}

/**
 * ประกอบ AuthSession ที่ตรวจสอบแล้วจาก JWT Payload + ข้อมูลสดจากฐานข้อมูล (Fail-Closed)
 * - คืนค่า null ทันทีหากบัญชีถูกลบ, ถูกปิดใช้งาน (is_active = false), หรือรหัสผ่านถูกเปลี่ยน
 * - คืนค่า Role และสิทธิ์คลังสินค้า (warehouses) ล่าสุดจากฐานข้อมูลเสมอ (ไม่เชื่อค่าเก่าใน JWT)
 */
export function buildVerifiedLiveSession(
  payload: AuthSession,
  lookup: LiveUserLookupResult
): AuthSession | null {
  if (lookup.status !== 'found') {
    return null
  }

  const dbUser = lookup.user
  if (!dbUser.is_active) {
    return null
  }

  if (payload.pwSig && dbUser.pwSig && payload.pwSig !== dbUser.pwSig) {
    return null
  }

  return {
    userId: dbUser.id,
    name: dbUser.name || payload.name,
    email: dbUser.email || payload.email,
    role: dbUser.role,
    warehouses: dbUser.warehouses,
    rememberMe: payload.rememberMe,
    pwSig: dbUser.pwSig || payload.pwSig,
  }
}

/**
 * สร้าง JWT Token สำหรับ Session
 * - หากติ๊ก rememberMe: Token จะมีอายุยาวนาน 10 ปี (3650d) จนกว่าผู้ใช้จะ logout หรือเปลี่ยนรหัสผ่าน
 * - หากไม่ติ๊ก rememberMe: Token มีอายุ 8 ชั่วโมง (หรือตาม Session ของเบราว์เซอร์)
 */
export async function createSession(payload: AuthSession, customExpiration?: string): Promise<string> {
  const expiration = customExpiration || (payload.rememberMe ? '3650d' : '8h')

  const token = await new SignJWT({ ...payload })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(expiration)
    .sign(SECRET)
  return token
}

/**
 * ตรวจสอบเฉพาะลายเซ็น JWT และวันหมดอายุ (ไม่เช็คฐานข้อมูล)
 * ใช้เฉพาะจุดที่ต้องการจัดการ DB check เอง (เช่น /api/auth/me, /api/auth/logout, getSession)
 */
export async function verifySessionToken(token: string): Promise<AuthSession | null> {
  try {
    const { payload } = await jwtVerify(token, SECRET)
    return payload as unknown as AuthSession
  } catch {
    return null
  }
}

/**
 * ตรวจสอบ Session สำหรับ API Routes ทุกตัวแบบ Fail-Closed:
 * 1. ตรวจสอบลายเซ็น JWT และวันหมดอายุ
 * 2. ตรวจสอบสถานะบัญชี (is_active), ลายเซ็นรหัสผ่าน (pwSig), Role และสิทธิ์คลังล่าสุดจากฐานข้อมูล (แคช 5 วินาที + Deduplication)
 * 3. หากบัญชีถูกลบ / ปิดใช้งาน / เปลี่ยนรหัสผ่าน -> คืนค่า null (API ตอบ 401 ทันที)
 * 4. หากสิทธิ์คลังหรือ Role ถูกปรับ -> API จะได้ค่าล่าสุดจาก DB เสมอ ไม่เชื่อค่าเก่าใน Cookie
 */
export async function verifySession(token: string): Promise<AuthSession | null> {
  const payload = await verifySessionToken(token)
  if (!payload || !payload.userId) return null

  const lookup = await getLiveAuthUser(payload.userId)
  return buildVerifiedLiveSession(payload, lookup)
}

/**
 * ดึงข้อมูล Session ปัจจุบันสำหรับ Server Components (ดึงสดจากฐานข้อมูลเสมอแบบ Fail-Closed)
 * ห่อด้วย React.cache() เพื่อ Deduplication ภายใน 1 Page Request (layout.tsx + page.tsx Query แค่ 1 ครั้ง)
 */
export const getSession = cache(async (): Promise<AuthSession | null> => {
  const cookieStore = await cookies()
  const token = cookieStore.get(COOKIE_NAME)?.value
  if (!token) return null

  const payload = await verifySessionToken(token)
  if (!payload || !payload.userId) return null

  const lookup = await getLiveAuthUser(payload.userId, { bypassCache: true })
  return buildVerifiedLiveSession(payload, lookup)
})

export async function setSessionCookie(token: string, rememberMe = false) {
  const cookieStore = await cookies()
  const maxAge = rememberMe ? 60 * 60 * 24 * 365 * 10 : 60 * 60 * 8 // 10 years or 8 hours
  cookieStore.set(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: rememberMe ? maxAge : undefined, // หากไม่ติ๊ก rememberMe ให้เป็น Session Cookie ที่หมดอายุเมื่อปิดเบราว์เซอร์
    path: '/',
  })
}

export async function clearSessionCookie() {
  const cookieStore = await cookies()
  cookieStore.delete(COOKIE_NAME)
}
