import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'
import { verifySession } from '@/lib/auth/session'
import { validateThaiCitizenId, parseDobInput } from '@/lib/utils'
import { appendEmployeeToSheet } from '@/lib/google-sheets'
import { recordAuditLog } from '@/lib/audit-log'

export const dynamic = 'force-dynamic'
export const revalidate = 0

// GET /api/employees
// Query params:
// - search: text search across first_name, last_name, po_id, id_card
// - warehouse: filter by warehouse id (or 'all')
// - status: filter by is_active ('all', 'active', 'inactive')
// - page: page number (1-based, default: 1)
// - limit: items per page (default: 100)
// - ids: comma-separated employee IDs (for exporting selected items)
// - all: if 'true', returns all matching items without pagination (for export)
export async function GET(request: NextRequest) {
  const token = request.cookies.get('dems_session')?.value
  const session = token ? await verifySession(token) : null
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { searchParams } = request.nextUrl
  const search = searchParams.get('search')?.trim() || ''
  const warehouse = searchParams.get('warehouse') || 'all'
  const status = searchParams.get('status') || 'all'
  const startDate = searchParams.get('start_date')?.trim() || ''
  const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10))
  const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '100', 10)))
  const idsParam = searchParams.get('ids')
  const fetchAll = searchParams.get('all') === 'true'
  const excludeBlacklisted = searchParams.get('exclude_blacklisted') === 'true'

  const supabase = createServerSupabaseClient()

  // Base query with joined banks and warehouses
  let query = supabase
    .from('employees')
    .select(
      `
      *,
      warehouses:warehouse (id, name),
      banks:bank_id (id, name, code)
    `,
      { count: 'exact' }
    )

  // 1. Specific IDs filter (when exporting selected rows)
  if (idsParam) {
    const ids = idsParam.split(',').map((id) => id.trim()).filter(Boolean)
    if (ids.length > 0) {
      query = query.in('id', ids)
    }
  }

  // 2. Warehouse filter
  if (warehouse && warehouse !== 'all') {
    query = query.eq('warehouse', warehouse)
  }

  // 2.1 Start date filter
  if (startDate) {
    query = query.eq('start_date', startDate)
  }

  // 3. Status filter
  if (status === 'active') {
    query = query.eq('is_active', true)
  } else if (status === 'inactive') {
    query = query.eq('is_active', false)
  }

  // 4. Search query (supports multi-word search e.g. "พงศกร เล็กดวง" or "นาย สมชาย")
  // Optimized: Type-aware targeted column matching to eliminate redundant regex scanning on 16,000+ rows
  if (search) {
    const words = search
      .split(/\s+/)
      .map((w) => w.replace(/[,()]/g, '').trim())
      .filter(Boolean)

    for (const word of words) {
      const s = `%${word}%`
      const isDigitsOnly = /^\d+$/.test(word)
      const isPoIdPattern = /^(po|os|ops)/i.test(word)
      const isThai = /[\u0E00-\u0E7F]/.test(word)
      const isThaiPrefix = /^(นาย|นาง|น\.ส|ด\.ช|ด\.ญ|คุณ)/.test(word)
      const isEnglish = /^[a-zA-Z\s]+$/.test(word)

      let targetFields: string[]

      if (isPoIdPattern) {
        // Explicit PO, OS, or OPS ID pattern e.g. "PO100001", "OS10002", "OPS123"
        targetFields = [`po_id.ilike.${s}`, `ops_id.ilike.${s}`]
      } else if (isDigitsOnly) {
        // Pure digits e.g. "1103700123456" (ID card), "0812345678" (phone), or "10001" (PO numeric part)
        targetFields = [`id_card.ilike.${s}`, `phone.ilike.${s}`, `po_id.ilike.${s}`]
      } else if (isThai) {
        // Thai text e.g. "สมชาย", "ใจดี" — ตรวจ prefix เฉพาะคำนำหน้าชื่อเพื่อลดการสแกนคอลัมน์ที่ไม่จำเป็น
        targetFields = isThaiPrefix
          ? [`first_name.ilike.${s}`, `last_name.ilike.${s}`, `prefix.ilike.${s}`]
          : [`first_name.ilike.${s}`, `last_name.ilike.${s}`]
      } else if (isEnglish) {
        // English text e.g. "John", "Smith"
        targetFields = [
          `first_name_en.ilike.${s}`,
          `last_name_en.ilike.${s}`,
          `first_name.ilike.${s}`,
          `last_name.ilike.${s}`,
        ]
      } else {
        // Mixed text fallback
        targetFields = [
          `first_name.ilike.${s}`,
          `last_name.ilike.${s}`,
          `po_id.ilike.${s}`,
          `id_card.ilike.${s}`,
        ]
      }

      query = query.or(targetFields.join(','))
    }
  }

  // Order by po_id descending (รหัสพนักงานล่าสุดขึ้นก่อนเสมอ เช่น PO110024, PO112025 โดยกลุ่ม PO จะอยู่บนสุดเสมอ)
  query = query
    .order('po_id', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .order('start_date', { ascending: false, nullsFirst: false })

  // Pagination (unless fetchAll is requested)
  if (!fetchAll && !idsParam) {
    const from = (page - 1) * limit
    const to = from + limit - 1
    query = query.range(from, to)
  }

  const { data, error, count } = await query

  if (error) {
    console.error('Error fetching employees:', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  const total = count ?? (data?.length || 0)
  const totalPages = Math.ceil(total / limit) || 1

  // Format joined fields and blacklist attributes for convenience
  const formatted = (data || []).map((emp: any) => {
    let is_blacklisted = emp.is_blacklisted ?? false
    let blacklist_reason = emp.blacklist_reason ?? null
    let blacklisted_at = emp.blacklisted_at ?? null
    let blacklisted_by = emp.blacklisted_by ?? null

    // Graceful fallback if stored in note metadata before SQL migration
    if (!is_blacklisted && emp.note && emp.note.includes('__BLACKLIST__:')) {
      try {
        const match = emp.note.match(/__BLACKLIST__:(.*?)__/)
        if (match) {
          const parsed = JSON.parse(match[1])
          is_blacklisted = true
          blacklist_reason = parsed.reason || null
          blacklisted_at = parsed.at || null
          blacklisted_by = parsed.by || null
        }
      } catch {}
    }

    const displayNote = emp.note ? emp.note.replace(/__BLACKLIST__:.*?__/g, '').trim() : emp.note

    return {
      ...emp,
      note: displayNote,
      is_blacklisted,
      blacklist_reason,
      blacklisted_at,
      blacklisted_by,
      warehouse_name: emp.warehouses?.name || emp.warehouse,
      bank_name: emp.banks?.name || undefined,
      bank_code: emp.banks?.code || undefined,
    }
  })

  const finalEmployees = excludeBlacklisted
    ? formatted.filter((emp: any) => !emp.is_blacklisted)
    : formatted

  return NextResponse.json(
    {
      employees: finalEmployees,
      total: excludeBlacklisted ? finalEmployees.length : total,
      page,
      limit,
      totalPages,
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        Pragma: 'no-cache',
        Expires: '0',
      },
    }
  )
}

// POST /api/employees
// Creates a new employee with automatic PO-id generation
export async function POST(request: NextRequest) {
  const token = request.cookies.get('dems_session')?.value
  const session = token ? await verifySession(token) : null
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  try {
    const body = await request.json()
    const {
      id_card,
      prefix,
      first_name,
      last_name,
      gender,
      first_name_en,
      last_name_en,
      dob,
      warehouse,
      start_date,
      phone,
      // Optional fields
      ops_id,
      ops_hub,
      ops_contract_type,
      ops_department,
      ops_designation,
      address_no,
      address_moo,
      address_trok,
      address_soi,
      address_road,
      address_tambon,
      address_amphoe,
      address_province,
      address_zipcode,
      address_full,
      bank_id,
      bank_account,
      promptpay_status,
      note,
    } = body

    // 1. Validation of required fields
    if (
      !id_card ||
      !prefix ||
      !first_name ||
      !last_name ||
      !gender ||
      !first_name_en ||
      !last_name_en ||
      !dob ||
      !warehouse ||
      !start_date ||
      !phone
    ) {
      return NextResponse.json(
        { error: 'กรุณากรอกข้อมูลให้ครบทุกช่องที่มีเครื่องหมายดอกจัน (*)' },
        { status: 400 }
      )
    }

    // Check user's warehouse permission if not super_admin
    if (
      session.role !== 'super_admin' &&
      (!session.warehouses || !session.warehouses.includes(warehouse))
    ) {
      return NextResponse.json(
        { error: `คุณไม่มีสิทธิ์เพิ่มพนักงานในคลัง ${warehouse}` },
        { status: 403 }
      )
    }

    // Clean id_card, phone & bank_account
    const cleanIdCard = id_card.replace(/[^0-9]/g, '')
    if (cleanIdCard.length !== 13) {
      return NextResponse.json(
        { error: 'เลขบัตรประชาชนต้องเป็นตัวเลข 13 หลัก' },
        { status: 400 }
      )
    }

    if (!validateThaiCitizenId(cleanIdCard)) {
      return NextResponse.json(
        { error: 'เลขบัตรประชาชนไม่ถูกต้องตามหลักการคำนวณ 13 หลักของกรมการปกครอง (Checksum ไม่ผ่าน)' },
        { status: 400 }
      )
    }

    // ตรวจสอบอายุต่ำกว่า 18 ปี
    const dobCheck = parseDobInput(dob)
    if (dobCheck.isUnder18) {
      return NextResponse.json(
        { error: `อายุพนักงานต้องไม่ต่ำกว่า 18 ปีบริบูรณ์ (ปัจจุบันอายุ ${dobCheck.age} ปี)` },
        { status: 400 }
      )
    }

    const cleanPhone = phone ? phone.replace(/[^0-9]/g, '') : ''
    if (cleanPhone.length !== 10) {
      return NextResponse.json(
        { error: 'เบอร์ติดต่อต้องเป็นตัวเลข 10 หลัก (เฉพาะตัวเลขเท่านั้น เช่น 0812345678)' },
        { status: 400 }
      )
    }

    const cleanBankAccount = bank_account ? bank_account.replace(/[^0-9]/g, '') : null

    // 1.1 Validate unconfirmed promptpay requires bank & account
    if (promptpay_status === 'ยังไม่ยืนยัน') {
      if (!bank_id || !cleanBankAccount) {
        return NextResponse.json(
          { error: 'กรณีไม่ยืนยันพร้อมเพย์ จำเป็นต้องระบุธนาคารและเลขที่บัญชี (เฉพาะตัวเลข ไม่ต้องมีขีด)' },
          { status: 400 }
        )
      }
    }

    const supabase = createServerSupabaseClient()

    // 2. Check duplicate id_card
    const { data: existing, error: checkErr } = await supabase
      .from('employees')
      .select('id, po_id, first_name, last_name')
      .eq('id_card', cleanIdCard)
      .maybeSingle()

    if (checkErr && checkErr.code !== 'PGRST116') {
      console.error('Check ID card error:', checkErr)
    }

    if (existing) {
      return NextResponse.json(
        {
          error: `เลขบัตรประชาชนนี้มีอยู่ในระบบแล้ว (${existing.first_name} ${existing.last_name} รหัส ${existing.po_id || '-'})`,
        },
        { status: 400 }
      )
    }

    // 3. Generate PO-id atomically via PostgreSQL RPC (with numeric-safe fallback & retry)
    const manualPoId = typeof body.po_id === 'string' ? body.po_id.trim() : ''

    const resolveNextPoId = async (minFloor: number): Promise<string | undefined> => {
      try {
        const { data: rpcPoId, error: rpcErr } = await supabase.rpc('generate_next_po_id')
        if (!rpcErr && typeof rpcPoId === 'string' && rpcPoId.trim()) {
          const rpcNum = parseInt(rpcPoId.trim().replace(/^PO/i, ''), 10)
          if (!isNaN(rpcNum) && rpcNum >= minFloor) {
            return rpcPoId.trim()
          }
        }
      } catch {}

      try {
        // Fallback if RPC is not installed yet: compute max numerically (handles >= 7 digits too)
        const { data: poRows } = await supabase
          .from('employees')
          .select('po_id')
          .or('po_id.gte.PO112025,po_id.like.PO_______%')
          .limit(5000)

        let maxNum = minFloor - 1
        for (const row of poRows || []) {
          if (typeof row.po_id === 'string' && /^PO\d+$/i.test(row.po_id)) {
            const numPart = parseInt(row.po_id.slice(2), 10)
            if (!isNaN(numPart) && numPart > maxNum) {
              maxNum = numPart
            }
          }
        }
        return `PO${Math.max(minFloor, maxNum + 1)}`
      } catch {
        return undefined
      }
    }

    // 4. Insert record (retry automatically if concurrent request claimed the same po_id)
    const baseInsertPayload: Record<string, unknown> = {
      id_card: cleanIdCard,
      prefix,
      first_name: first_name.trim(),
      last_name: last_name.trim(),
      gender,
      first_name_en: first_name_en.trim(),
      last_name_en: last_name_en.trim(),
      dob,
      warehouse,
      start_date,
      phone: cleanPhone,
      ops_id: ops_id?.trim() || null,
      ops_hub: ops_hub?.trim() || null,
      ops_contract_type: ops_contract_type?.trim() || null,
      ops_department: ops_department?.trim() || null,
      ops_designation: ops_designation?.trim() || null,
      address_no: address_no?.trim() || null,
      address_moo: address_moo?.trim() || null,
      address_trok: address_trok?.trim() || null,
      address_soi: address_soi?.trim() || null,
      address_road: address_road?.trim() || null,
      address_tambon: address_tambon?.trim() || null,
      address_amphoe: address_amphoe?.trim() || null,
      address_province: address_province?.trim() || null,
      address_zipcode: address_zipcode?.trim() || null,
      address_full: address_full?.trim() || null,
      bank_id: bank_id || null,
      bank_account: cleanBankAccount || null,
      promptpay_status: promptpay_status || 'ยังไม่ยืนยัน',
      note: note?.trim() || null,
      is_active: true,
    }

    let newEmp: any = null
    let insertErr: any = null
    let nextFloor = 112025
    const maxAttempts = manualPoId ? 1 : 5

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const assignedPoId = manualPoId || (await resolveNextPoId(nextFloor))
      const insertPayload = assignedPoId
        ? { ...baseInsertPayload, po_id: assignedPoId }
        : baseInsertPayload

      const res = await supabase
        .from('employees')
        .insert(insertPayload)
        .select(`
          *,
          warehouses:warehouse (id, name),
          banks:bank_id (id, name, code)
        `)
        .single()

      newEmp = res.data
      insertErr = res.error

      if (!insertErr) break

      // Retry only when unique constraint collided on po_id (not id_card)
      const isPoCollision =
        insertErr.code === '23505' && String(insertErr.message || '').includes('po_id')
      if (!isPoCollision) break

      const collidedNum = assignedPoId ? parseInt(assignedPoId.replace(/^PO/i, ''), 10) : NaN
      nextFloor = !isNaN(collidedNum) ? Math.max(nextFloor + 1, collidedNum + 1) : nextFloor + 1
    }

    if (insertErr) {
      console.error('Insert employee error:', insertErr)
      return NextResponse.json({ error: insertErr.message }, { status: 500 })
    }

    const formattedEmployee = {
      ...newEmp,
      warehouse_name: newEmp?.warehouses?.name || newEmp?.warehouse,
      bank_name: newEmp?.banks?.name || undefined,
      bank_code: newEmp?.banks?.code || undefined,
    }

    // Sync to Google Sheets with timeout protection (ensures Vercel completes before freezing)
    try {
      await Promise.race([
        appendEmployeeToSheet(formattedEmployee),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Sheet sync timeout')), 4000)),
      ])
    } catch (sheetErr) {
      console.warn('Google Sheets sync warning (create):', sheetErr)
    }

    recordAuditLog({
      request,
      session,
      action: 'CREATE',
      menu: 'employees',
      warehouse: formattedEmployee.warehouse,
      targetId: formattedEmployee.id,
      targetName: `${formattedEmployee.po_id || '-'} ${formattedEmployee.prefix || ''}${formattedEmployee.first_name} ${formattedEmployee.last_name}`.trim(),
      summary: `เพิ่มพนักงานใหม่ ${formattedEmployee.po_id || '-'} ${formattedEmployee.prefix || ''}${formattedEmployee.first_name} ${formattedEmployee.last_name} (คลัง ${formattedEmployee.warehouse})`,
      meta: {
        po_id: formattedEmployee.po_id,
        ops_id: formattedEmployee.ops_id,
        warehouse: formattedEmployee.warehouse,
        start_date: formattedEmployee.start_date,
        phone: formattedEmployee.phone,
      },
    })

    return NextResponse.json({ employee: formattedEmployee }, { status: 201 })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
