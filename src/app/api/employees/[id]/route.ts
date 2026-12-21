import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase/server'
import { verifySession } from '@/lib/auth/session'
import { parseDobInput, validateThaiCitizenId, normalizeIsoDate } from '@/lib/utils'
import { scheduleEmployeeSheetSync } from '@/lib/google-sheets'
import { recordAuditLog, buildFieldChanges } from '@/lib/audit-log'

export const dynamic = 'force-dynamic'
export const revalidate = 0

// GET /api/employees/[id]
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const token = request.cookies.get('dems_session')?.value
  const session = token ? await verifySession(token) : null
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params
  const supabase = createServerSupabaseClient()

  const { data, error } = await supabase
    .from('employees')
    .select(`
      *,
      warehouses:warehouse (id, name),
      banks:bank_id (id, name, code)
    `)
    .eq('id', id)
    .single()

  if (error || !data) {
    return NextResponse.json({ error: 'ไม่พบข้อมูลพนักงาน' }, { status: 404 })
  }

  let is_blacklisted = data.is_blacklisted ?? false
  let blacklist_reason = data.blacklist_reason ?? null
  let blacklisted_at = data.blacklisted_at ?? null
  let blacklisted_by = data.blacklisted_by ?? null

  if (!is_blacklisted && data.note && data.note.includes('__BLACKLIST__:')) {
    try {
      const match = data.note.match(/__BLACKLIST__:(.*?)__/)
      if (match) {
        const parsed = JSON.parse(match[1])
        is_blacklisted = true
        blacklist_reason = parsed.reason || null
        blacklisted_at = parsed.at || null
        blacklisted_by = parsed.by || null
      }
    } catch {}
  }

  const displayNote = data.note ? data.note.replace(/__BLACKLIST__:.*?__/g, '').trim() : data.note

  const formatted = {
    ...data,
    note: displayNote,
    is_blacklisted,
    blacklist_reason,
    blacklisted_at,
    blacklisted_by,
    warehouse_name: data.warehouses?.name || data.warehouse,
    bank_name: data.banks?.name || undefined,
    bank_code: data.banks?.code || undefined,
  }

  return NextResponse.json({ employee: formatted })
}

// PUT /api/employees/[id]
// Updates employee details (including id_card with 13-digit format and duplicate validation)
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const token = request.cookies.get('dems_session')?.value
  const session = token ? await verifySession(token) : null
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params

  try {
    const body = await request.json()

    // Required fields validation
    if (
      !body.id_card ||
      !body.prefix ||
      !body.first_name ||
      !body.last_name ||
      !body.gender ||
      !body.first_name_en ||
      !body.last_name_en ||
      !body.dob ||
      !body.warehouse ||
      !body.start_date ||
      !body.phone
    ) {
      return NextResponse.json(
        { error: 'กรุณากรอกข้อมูลให้ครบทุกช่องที่มีเครื่องหมายดอกจัน (*)' },
        { status: 400 }
      )
    }

    // Check user's warehouse permission if not super_admin
    if (
      session.role !== 'super_admin' &&
      (!session.warehouses || !session.warehouses.includes(body.warehouse))
    ) {
      return NextResponse.json(
        { error: `คุณไม่มีสิทธิ์แก้ไขหรือย้ายพนักงานไปยังคลัง ${body.warehouse}` },
        { status: 403 }
      )
    }

    // Clean and validate id_card (13 digits + Thai Checksum)
    const cleanIdCard = body.id_card ? body.id_card.replace(/[^0-9]/g, '') : ''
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

    // Clean and validate phone (10 digits)
    const cleanPhone = body.phone ? body.phone.replace(/[^0-9]/g, '') : ''
    if (cleanPhone.length !== 10) {
      return NextResponse.json(
        { error: 'เบอร์ติดต่อต้องเป็นตัวเลข 10 หลัก (เฉพาะตัวเลขเท่านั้น เช่น 0812345678)' },
        { status: 400 }
      )
    }

    const cleanBankAccount = body.bank_account ? body.bank_account.replace(/[^0-9]/g, '') : null

    // Validate unconfirmed promptpay requires bank & account
    if (body.promptpay_status === 'ยังไม่ยืนยัน') {
      if (!body.bank_id || !cleanBankAccount) {
        return NextResponse.json(
          { error: 'กรณีไม่ยืนยันพร้อมเพย์ จำเป็นต้องระบุธนาคารและเลขที่บัญชี (เฉพาะตัวเลข ไม่ต้องมีขีด)' },
          { status: 400 }
        )
      }
    }

    // ตรวจสอบความถูกต้องของวันเกิดและอายุต่ำกว่า 18 ปี
    const normalizedDob = normalizeIsoDate(body.dob, { minYear: 1900, maxYear: new Date().getFullYear() })
    if (!normalizedDob) {
      return NextResponse.json(
        { error: 'รูปแบบวันเดือนปีเกิดไม่ถูกต้อง (กรุณากรอก วว/ดด/ปปปป พ.ศ. เช่น 24/12/2540)' },
        { status: 400 }
      )
    }
    const dobCheck = parseDobInput(normalizedDob)
    if (dobCheck.isUnder18) {
      return NextResponse.json(
        { error: `อายุพนักงานต้องไม่ต่ำกว่า 18 ปีบริบูรณ์ (ปัจจุบันอายุ ${dobCheck.age} ปี)` },
        { status: 400 }
      )
    }
    if (dobCheck.error || !dobCheck.birthDate) {
      return NextResponse.json(
        { error: dobCheck.error || 'วันเดือนปีเกิดไม่ถูกต้อง' },
        { status: 400 }
      )
    }

    // ตรวจสอบความถูกต้องของวันที่เริ่มงาน
    const normalizedStartDate = normalizeIsoDate(body.start_date, { minYear: 1990, maxYear: 2100 })
    if (!normalizedStartDate) {
      return NextResponse.json(
        { error: 'รูปแบบวันที่เริ่มงานไม่ถูกต้อง (กรุณากรอก วว/ดด/ปปปป ค.ศ. เช่น 21/12/2026)' },
        { status: 400 }
      )
    }

    const supabase = createServerSupabaseClient()

    // ตรวจสอบความซ้ำซ้อนของเลขบัตรประชาชน และดึงข้อมูลเดิมพร้อมกันเพื่อเก็บ Audit Diff (0ms added roundtrip)
    const [{ data: duplicateEmp, error: checkErr }, { data: prevEmp }] = await Promise.all([
      supabase
        .from('employees')
        .select('id, po_id, first_name, last_name')
        .eq('id_card', cleanIdCard)
        .neq('id', id)
        .maybeSingle(),
      supabase
        .from('employees')
        .select('po_id, ops_id, id_card, prefix, first_name, last_name, first_name_en, last_name_en, gender, dob, warehouse, start_date, phone, bank_id, bank_account, promptpay_status, note, is_active, banks:bank_id(name)')
        .eq('id', id)
        .maybeSingle(),
    ])

    if (checkErr && checkErr.code !== 'PGRST116') {
      console.error('Check duplicate ID card error:', checkErr)
    }

    if (duplicateEmp) {
      return NextResponse.json(
        {
          error: `เลขบัตรประชาชนนี้มีอยู่ในระบบแล้ว (${duplicateEmp.first_name} ${duplicateEmp.last_name} รหัส ${duplicateEmp.po_id || '-'})`,
        },
        { status: 400 }
      )
    }

    const updatePayload: any = {
      id_card: cleanIdCard,
      prefix: body.prefix,
      first_name: body.first_name.trim(),
      last_name: body.last_name.trim(),
      gender: body.gender,
      first_name_en: body.first_name_en.trim(),
      last_name_en: body.last_name_en.trim(),
      dob: normalizedDob,
      warehouse: body.warehouse,
      start_date: normalizedStartDate,
      phone: cleanPhone,
      ops_id: body.ops_id?.trim() || null,
      ops_hub: body.ops_hub?.trim() || null,
      ops_contract_type: body.ops_contract_type?.trim() || null,
      ops_department: body.ops_department?.trim() || null,
      ops_designation: body.ops_designation?.trim() || null,
      address_no: body.address_no?.trim() || null,
      address_moo: body.address_moo?.trim() || null,
      address_trok: body.address_trok?.trim() || null,
      address_soi: body.address_soi?.trim() || null,
      address_road: body.address_road?.trim() || null,
      address_tambon: body.address_tambon?.trim() || null,
      address_amphoe: body.address_amphoe?.trim() || null,
      address_province: body.address_province?.trim() || null,
      address_zipcode: body.address_zipcode?.trim() || null,
      address_full: body.address_full?.trim() || null,
      bank_id: body.bank_id || null,
      bank_account: cleanBankAccount || null,
      promptpay_status: body.promptpay_status || 'ยังไม่ยืนยัน',
      note: body.note?.trim() || null,
      is_active: body.is_active !== undefined ? body.is_active : true,
      updated_at: new Date().toISOString(),
    }

    const { data: updated, error } = await supabase
      .from('employees')
      .update(updatePayload)
      .eq('id', id)
      .select(`
        *,
        warehouses:warehouse (id, name),
        banks:bank_id (id, name, code)
      `)
      .single()

    if (error) {
      console.error('Update employee error:', error)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    let is_blacklisted = updated.is_blacklisted ?? false
    let blacklist_reason = updated.blacklist_reason ?? null
    let blacklisted_at = updated.blacklisted_at ?? null
    let blacklisted_by = updated.blacklisted_by ?? null

    if (!is_blacklisted && updated.note && updated.note.includes('__BLACKLIST__:')) {
      try {
        const match = updated.note.match(/__BLACKLIST__:(.*?)__/)
        if (match) {
          const parsed = JSON.parse(match[1])
          is_blacklisted = true
          blacklist_reason = parsed.reason || null
          blacklisted_at = parsed.at || null
          blacklisted_by = parsed.by || null
        }
      } catch {}
    }

    const displayNote = updated.note ? updated.note.replace(/__BLACKLIST__:.*?__/g, '').trim() : updated.note

    const formatted = {
      ...updated,
      note: displayNote,
      is_blacklisted,
      blacklist_reason,
      blacklisted_at,
      blacklisted_by,
      warehouse_name: updated.warehouses?.name || updated.warehouse,
      bank_name: updated.banks?.name || undefined,
      bank_code: updated.banks?.code || undefined,
    }

    // Sync to Google Sheets แบบ Non-Blocking ผ่าน after() ภายใต้ Distributed Lock
    scheduleEmployeeSheetSync(formatted, 'update')

    const prevBankName = (prevEmp as any)?.banks?.name || null
    const prevCleanNote = prevEmp?.note ? prevEmp.note.replace(/__BLACKLIST__:.*?__/g, '').trim() : null
    const empChanges = buildFieldChanges(
      prevEmp
        ? { ...prevEmp, bank_name: prevBankName, note: prevCleanNote }
        : null,
      { ...formatted, bank_name: formatted.bank_name || null, note: formatted.note || null },
      [
        { key: 'prefix', label: 'คำนำหน้า' },
        { key: 'first_name', label: 'ชื่อ (ไทย)' },
        { key: 'last_name', label: 'นามสกุล (ไทย)' },
        { key: 'first_name_en', label: 'ชื่อ (อังกฤษ)' },
        { key: 'last_name_en', label: 'นามสกุล (อังกฤษ)' },
        { key: 'id_card', label: 'เลขบัตรประชาชน' },
        { key: 'phone', label: 'เบอร์ติดต่อ' },
        { key: 'warehouse', label: 'คลังสินค้า' },
        { key: 'start_date', label: 'วันที่เริ่มงาน' },
        { key: 'dob', label: 'วันเกิด' },
        { key: 'ops_id', label: 'รหัส OPS' },
        { key: 'bank_name', label: 'ธนาคาร' },
        { key: 'bank_account', label: 'เลขที่บัญชี' },
        { key: 'promptpay_status', label: 'สถานะพร้อมเพย์' },
        { key: 'is_active', label: 'สถานะพนักงาน' },
        { key: 'note', label: 'หมายเหตุ' },
      ]
    )

    const changedLabels = empChanges.slice(0, 4).map((c) => c.label).join(', ')
    const empDisplay = `${formatted.po_id || '-'} ${formatted.prefix || ''}${formatted.first_name} ${formatted.last_name}`.trim()
    recordAuditLog({
      request,
      session,
      action: 'UPDATE',
      menu: 'employees',
      warehouse: formatted.warehouse,
      targetId: formatted.id,
      targetName: empDisplay,
      summary:
        empChanges.length > 0
          ? `แก้ไขข้อมูลพนักงาน ${empDisplay} (${changedLabels}${empChanges.length > 4 ? ` และอีก ${empChanges.length - 4} รายการ` : ''})`
          : `บันทึกข้อมูลพนักงาน ${empDisplay}`,
      changes: empChanges,
      meta: { po_id: formatted.po_id, changed_count: empChanges.length },
    })

    return NextResponse.json({ employee: formatted })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
