import crypto from 'crypto'
import { createServerSupabaseClient } from '@/lib/supabase/server'

export const GOOGLE_SHEETS_EMPLOYEES_LOCK_KEY = 'google_sheets:employees'

/**
 * สร้าง Lock Key แยกตาม Spreadsheet ID เพื่อรองรับการซิงค์หลายชีตพร้อมกันแบบ Parallel (สูงสุด 10 ชีต)
 * โดยไม่ให้ชีตหนึ่งไปบล็อกชีตอื่น
 */
export function getSheetLockKey(spreadsheetId?: string | null): string {
  const clean = spreadsheetId?.trim()
  return clean ? `${GOOGLE_SHEETS_EMPLOYEES_LOCK_KEY}:${clean}` : GOOGLE_SHEETS_EMPLOYEES_LOCK_KEY
}

// In-process queue mutex เพื่อจัดคิวคำขอพร้อมกันภายใน Serverless Instance เดียวกันก่อนแตะ DB
const localQueues = new Map<string, Promise<void>>()

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isMissingLockRpcError(err: any): boolean {
  const code = String(err?.code || '')
  const msg = String(err?.message || '')
  return (
    code === 'PGRST202' ||
    code === '42883' ||
    code === '42P01' ||
    msg.includes('acquire_sync_lock') ||
    msg.includes('sync_locks')
  )
}

async function runWithLocalMutex<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = localQueues.get(lockKey) || Promise.resolve()
  let releaseCurrent!: () => void
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve
  })
  const tail = prev.then(() => current)
  localQueues.set(lockKey, tail)

  await prev
  try {
    return await fn()
  } finally {
    releaseCurrent()
    if (localQueues.get(lockKey) === tail) {
      localQueues.delete(lockKey)
    }
  }
}

export interface SheetSyncLockOptions {
  lockKey?: string
  ttlSeconds?: number
  maxWaitMs?: number
  /** หากเกิน maxWaitMs แล้วยังมีคิวอื่นถือล็อกอยู่: 'skip' = ข้ามอย่างนุ่มนวล, 'proceed' = ทำงานต่อแบบ fallback */
  onBusy?: 'skip' | 'proceed'
}

export type SheetSyncLockOutcome<T> =
  | { executed: true; result: T; lockMode: 'distributed' | 'local-fallback' }
  | { executed: false; busy: true }

/**
 * ครอบการทำงานที่อ่าน/เขียน Google Sheets ด้วย Distributed Lease Lock (Supabase) + Local Mutex
 * - กัน Race Condition ระหว่าง หน้าเว็บ + Supabase Webhook + Vercel Cron ที่อาจวิ่งชนกันจนเกิดแถวซ้ำ
 * - รองรับ PgBouncer Transaction Pooling และมี TTL ปลดล็อกเองหาก Process ล่มกลางทาง
 * - หากยังไม่ได้รัน SQL สร้างตาราง sync_locks จะ fallback ใช้ Local Mutex อัตโนมัติไม่ให้ระบบพัง
 */
export async function withGoogleSheetsSyncLock<T>(
  fn: () => Promise<T>,
  options?: SheetSyncLockOptions
): Promise<SheetSyncLockOutcome<T>> {
  const lockKey = options?.lockKey || GOOGLE_SHEETS_EMPLOYEES_LOCK_KEY
  const ttlSeconds = options?.ttlSeconds ?? 45
  const maxWaitMs = options?.maxWaitMs ?? 20_000
  const onBusy = options?.onBusy ?? 'skip'

  return runWithLocalMutex(lockKey, async () => {
    const owner = `${Date.now()}-${crypto.randomUUID()}`
    const deadline = Date.now() + maxWaitMs
    const supabase = createServerSupabaseClient()

    let acquiredDistributed = false
    let fallbackToLocal = false

    while (true) {
      try {
        const { data, error } = await supabase.rpc('acquire_sync_lock', {
          p_lock_key: lockKey,
          p_owner: owner,
          p_ttl_seconds: ttlSeconds,
        })

        if (error) {
          if (isMissingLockRpcError(error)) {
            fallbackToLocal = true
            break
          }
          // DB error ชั่วคราวอื่นๆ -> fallback local เพื่อไม่ให้ข้อมูลหาย
          console.warn('Google Sheets sync lock RPC warning:', error.message)
          fallbackToLocal = true
          break
        }

        if (data === true) {
          acquiredDistributed = true
          break
        }
      } catch (err) {
        console.warn('Google Sheets sync lock acquire error, falling back to local mutex:', err)
        fallbackToLocal = true
        break
      }

      if (Date.now() >= deadline) {
        if (onBusy === 'proceed') {
          fallbackToLocal = true
          break
        }
        return { executed: false, busy: true }
      }

      // รอแบบสุ่ม jitter 350–650ms เพื่อไม่ให้หลาย Instance ยิงขอ Lock พร้อมกันเป๊ะ
      const jitterMs = 350 + Math.floor(Math.random() * 300)
      await sleep(Math.min(jitterMs, Math.max(50, deadline - Date.now())))
    }

    try {
      const result = await fn()
      return {
        executed: true,
        result,
        lockMode: acquiredDistributed ? 'distributed' : 'local-fallback',
      }
    } finally {
      if (acquiredDistributed && !fallbackToLocal) {
        try {
          await supabase.rpc('release_sync_lock', {
            p_lock_key: lockKey,
            p_owner: owner,
          })
        } catch (err) {
          console.warn('Google Sheets sync lock release warning (TTL will auto-expire):', err)
        }
      }
    }
  })
}
