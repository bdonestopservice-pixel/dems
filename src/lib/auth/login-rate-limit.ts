import type { NextRequest } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'

/**
 * ค่ามาตรฐาน Login Rate Limiting (ปรับให้รองรับการใช้งานจริงในคลังสินค้าที่แชร์ Wi-Fi/NAT IP ร่วมกัน):
 * - ต่อบัญชี (Email): ผิดได้ไม่เกิน 5 ครั้งใน 15 นาที (ล็อกเฉพาะอีเมลนั้น ไม่กระทบเพื่อนร่วมคลัง)
 * - ต่อ IP (กัน Bot ยิงสุ่มหลายอีเมล): ผิดได้ไม่เกิน 20 ครั้งใน 15 นาที
 */
export const LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000 // 15 นาที
export const LOGIN_EMAIL_MAX_FAILURES = 5
export const LOGIN_IP_MAX_FAILURES = 20

const MAX_MEMORY_BUCKETS = 2000

const memEmailFailures = new Map<string, number[]>()
const memIpFailures = new Map<string, number[]>()

export interface WindowEvaluation {
  blocked: boolean
  count: number
  remainingAttempts: number
  retryAfterSeconds: number
}

export interface LoginRateLimitResult {
  allowed: boolean
  reason?: 'email' | 'ip'
  retryAfterSeconds: number
  message?: string
}

export function extractLoginClientIp(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for')
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim()
    if (first) return first
  }
  const realIp = request.headers.get('x-real-ip')?.trim()
  if (realIp) return realIp
  return 'unknown'
}

export function normalizeLoginEmail(email: string): string {
  return email.trim().toLowerCase()
}

function escapeIlikeExact(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

/**
 * ประเมิน Sliding Window ของความพยายามที่ล้มเหลว (Pure function สำหรับทดสอบได้แม่นยำ)
 */
export function evaluateWindowAttempts(
  timestamps: number[],
  nowMs: number,
  windowMs: number,
  maxFailures: number,
  resetAfterMs = 0
): WindowEvaluation {
  const cutoff = Math.max(nowMs - windowMs, resetAfterMs)
  const active = timestamps.filter((t) => t > cutoff).sort((a, b) => a - b)

  if (active.length >= maxFailures) {
    const oldestRelevant = active[active.length - maxFailures]
    const retryAfterMs = Math.max(1000, oldestRelevant + windowMs - nowMs)
    return {
      blocked: true,
      count: active.length,
      remainingAttempts: 0,
      retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
    }
  }

  return {
    blocked: false,
    count: active.length,
    remainingAttempts: Math.max(0, maxFailures - active.length),
    retryAfterSeconds: 0,
  }
}

export function formatLockoutMessage(retryAfterSeconds: number, reason: 'email' | 'ip'): string {
  const mins = Math.max(1, Math.ceil(retryAfterSeconds / 60))
  if (reason === 'ip') {
    return `ตรวจพบการพยายามเข้าสู่ระบบผิดพลาดจำนวนมากจากเครือข่ายนี้ กรุณารออีก ${mins} นาที แล้วลองใหม่อีกครั้ง`
  }
  return `พยายามเข้าสู่ระบบผิดเกินจำนวนครั้งที่กำหนด กรุณารออีก ${mins} นาที หรือติดต่อผู้ดูแลระบบเพื่อรีเซ็ตรหัสผ่าน`
}

function pruneMapIfNeeded(map: Map<string, number[]>, nowMs: number) {
  if (map.size < MAX_MEMORY_BUCKETS) return
  const cutoff = nowMs - LOGIN_RATE_LIMIT_WINDOW_MS
  for (const [k, list] of map.entries()) {
    const kept = list.filter((t) => t > cutoff)
    if (kept.length === 0) map.delete(k)
    else map.set(k, kept)
  }
  if (map.size >= MAX_MEMORY_BUCKETS) {
    const oldest = map.keys().next().value
    if (oldest) map.delete(oldest)
  }
}

function getMemoryAttempts(map: Map<string, number[]>, key: string, nowMs: number): number[] {
  const list = map.get(key)
  if (!list || list.length === 0) return []
  const cutoff = nowMs - LOGIN_RATE_LIMIT_WINDOW_MS
  const active = list.filter((t) => t > cutoff)
  if (active.length === 0) {
    map.delete(key)
  } else if (active.length !== list.length) {
    map.set(key, active)
  }
  return active
}

/**
 * Layer 1a: ตรวจสอบเฉพาะ IP flood ในหน่วยความจำทันที (0ms) ก่อนแตะฐานข้อมูล
 */
export function checkFastInMemoryIpLimit(ip: string): LoginRateLimitResult {
  if (!ip || ip === 'unknown') return { allowed: true, retryAfterSeconds: 0 }
  const now = Date.now()
  const ipEval = evaluateWindowAttempts(
    getMemoryAttempts(memIpFailures, ip, now),
    now,
    LOGIN_RATE_LIMIT_WINDOW_MS,
    LOGIN_IP_MAX_FAILURES
  )
  if (ipEval.blocked) {
    return {
      allowed: false,
      reason: 'ip',
      retryAfterSeconds: ipEval.retryAfterSeconds,
      message: formatLockoutMessage(ipEval.retryAfterSeconds, 'ip'),
    }
  }
  return { allowed: true, retryAfterSeconds: 0 }
}

/**
 * Layer 1: ตรวจสอบ In-Memory ทันที (0ms) เพื่อกันบอทยิงถล่มก่อนแตะ DB / bcrypt
 */
export function checkFastInMemoryLoginLimit(ip: string, email: string): LoginRateLimitResult {
  const now = Date.now()
  const normEmail = normalizeLoginEmail(email)

  if (ip && ip !== 'unknown') {
    const ipEval = evaluateWindowAttempts(
      getMemoryAttempts(memIpFailures, ip, now),
      now,
      LOGIN_RATE_LIMIT_WINDOW_MS,
      LOGIN_IP_MAX_FAILURES
    )
    if (ipEval.blocked) {
      return {
        allowed: false,
        reason: 'ip',
        retryAfterSeconds: ipEval.retryAfterSeconds,
        message: formatLockoutMessage(ipEval.retryAfterSeconds, 'ip'),
      }
    }
  }

  if (normEmail) {
    const emailEval = evaluateWindowAttempts(
      getMemoryAttempts(memEmailFailures, normEmail, now),
      now,
      LOGIN_RATE_LIMIT_WINDOW_MS,
      LOGIN_EMAIL_MAX_FAILURES
    )
    if (emailEval.blocked) {
      return {
        allowed: false,
        reason: 'email',
        retryAfterSeconds: emailEval.retryAfterSeconds,
        message: formatLockoutMessage(emailEval.retryAfterSeconds, 'email'),
      }
    }
  }

  return { allowed: true, retryAfterSeconds: 0 }
}

/**
 * Layer 2: ตรวจสอบข้าม Vercel Serverless Instances ผ่านตาราง audit_logs (ใช้ Index idx_audit_logs_action_created)
 * - หาก Super Admin รีเซ็ตรหัสผ่านให้ผู้ใช้ (userUpdatedAt) หรือผู้ใช้ล็อกอินสำเร็จล่าสุด ระบบจะปลดล็อกให้อัตโนมัติ
 */
export async function checkPersistentLoginLimit(params: {
  ip: string
  email: string
  userUpdatedAt?: string | null
}): Promise<LoginRateLimitResult> {
  const now = Date.now()
  const normEmail = normalizeLoginEmail(params.email)
  const windowStartIso = new Date(now - LOGIN_RATE_LIMIT_WINDOW_MS).toISOString()
  const userUpdatedMs = params.userUpdatedAt ? Date.parse(params.userUpdatedAt) : 0
  const validUserUpdatedMs = Number.isFinite(userUpdatedMs) ? userUpdatedMs : 0

  try {
    const supabase = createServerSupabaseClient()
    const escapedEmail = escapeIlikeExact(normEmail)

    const [emailFailRes, ipFailRes] = await Promise.all([
      normEmail
        ? supabase
            .from('audit_logs')
            .select('created_at')
            .eq('action', 'LOGIN_FAILED')
            .ilike('user_email', escapedEmail)
            .gte('created_at', windowStartIso)
            .order('created_at', { ascending: false })
            .limit(LOGIN_EMAIL_MAX_FAILURES + 5)
        : Promise.resolve({ data: [], error: null }),
      params.ip && params.ip !== 'unknown'
        ? supabase
            .from('audit_logs')
            .select('created_at')
            .eq('action', 'LOGIN_FAILED')
            .eq('ip_address', params.ip)
            .gte('created_at', windowStartIso)
            .order('created_at', { ascending: false })
            .limit(LOGIN_IP_MAX_FAILURES + 5)
        : Promise.resolve({ data: [], error: null }),
    ])

    // 1. ตรวจ IP flood limit ก่อน
    const dbIpTs = (ipFailRes.data || [])
      .map((r: any) => Date.parse(r.created_at))
      .filter((t: number) => Number.isFinite(t))
    const memIpTs = params.ip && params.ip !== 'unknown' ? getMemoryAttempts(memIpFailures, params.ip, now) : []
    const effectiveIpTs = memIpTs.length >= dbIpTs.length ? memIpTs : dbIpTs

    if (params.ip && params.ip !== 'unknown') {
      const ipEval = evaluateWindowAttempts(
        effectiveIpTs,
        now,
        LOGIN_RATE_LIMIT_WINDOW_MS,
        LOGIN_IP_MAX_FAILURES
      )
      if (ipEval.blocked) {
        return {
          allowed: false,
          reason: 'ip',
          retryAfterSeconds: ipEval.retryAfterSeconds,
          message: formatLockoutMessage(ipEval.retryAfterSeconds, 'ip'),
        }
      }
    }

    // 2. ตรวจ Per-Account (Email) limit
    const dbEmailTs = (emailFailRes.data || [])
      .map((r: any) => Date.parse(r.created_at))
      .filter((t: number) => Number.isFinite(t))
    const memEmailTs = normEmail ? getMemoryAttempts(memEmailFailures, normEmail, now) : []

    if (dbEmailTs.length >= LOGIN_EMAIL_MAX_FAILURES || memEmailTs.length >= LOGIN_EMAIL_MAX_FAILURES) {
      // ตรวจสอบเวลาล็อกอินสำเร็จล่าสุด (เฉพาะตอนที่พบว่าผิดครบเกณฑ์ เพื่อไม่เพิ่ม query ให้การล็อกอินปกติ)
      let lastSuccessMs = 0
      if (normEmail) {
        const { data: lastLogin } = await supabase
          .from('audit_logs')
          .select('created_at')
          .eq('action', 'LOGIN')
          .ilike('user_email', escapedEmail)
          .gte('created_at', windowStartIso)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (lastLogin?.created_at) {
          const parsed = Date.parse(lastLogin.created_at)
          if (Number.isFinite(parsed)) lastSuccessMs = parsed
        }
      }

      const resetFloor = Math.max(lastSuccessMs, validUserUpdatedMs)
      const memEval = evaluateWindowAttempts(
        memEmailTs,
        now,
        LOGIN_RATE_LIMIT_WINDOW_MS,
        LOGIN_EMAIL_MAX_FAILURES,
        resetFloor
      )
      const dbEval = evaluateWindowAttempts(
        dbEmailTs,
        now,
        LOGIN_RATE_LIMIT_WINDOW_MS,
        LOGIN_EMAIL_MAX_FAILURES,
        resetFloor
      )

      const blockedEval = memEval.blocked
        ? dbEval.blocked
          ? memEval.retryAfterSeconds >= dbEval.retryAfterSeconds
            ? memEval
            : dbEval
          : memEval
        : dbEval.blocked
          ? dbEval
          : null

      if (blockedEval) {
        return {
          allowed: false,
          reason: 'email',
          retryAfterSeconds: blockedEval.retryAfterSeconds,
          message: formatLockoutMessage(blockedEval.retryAfterSeconds, 'email'),
        }
      }
    }
  } catch {
    // หาก audit_logs ยังไม่พร้อมหรือเกิด error ชั่วคราว ให้ fallback ใช้ Layer 1 In-Memory ต่อได้โดยไม่พัง
  }

  return { allowed: true, retryAfterSeconds: 0 }
}

/**
 * บันทึกความพยายามที่ล้มเหลวลง In-Memory ทันที (ป้องกันการยิงรัวก่อนที่ after() จะเขียน DB เสร็จ)
 */
export function recordLoginFailureInMemory(ip: string, email: string) {
  const now = Date.now()
  const normEmail = normalizeLoginEmail(email)

  if (normEmail) {
    pruneMapIfNeeded(memEmailFailures, now)
    const active = getMemoryAttempts(memEmailFailures, normEmail, now)
    active.push(now)
    memEmailFailures.set(normEmail, active)
  }

  if (ip && ip !== 'unknown') {
    pruneMapIfNeeded(memIpFailures, now)
    const active = getMemoryAttempts(memIpFailures, ip, now)
    active.push(now)
    memIpFailures.set(ip, active)
  }
}

/**
 * ล้างตัวนับความผิดพลาดของอีเมลนี้ (เรียกเมื่อล็อกอินสำเร็จ หรือเมื่อ Super Admin รีเซ็ตรหัสผ่านให้)
 */
export function clearLoginRateLimit(email?: string | null) {
  if (!email) return
  memEmailFailures.delete(normalizeLoginEmail(email))
}
