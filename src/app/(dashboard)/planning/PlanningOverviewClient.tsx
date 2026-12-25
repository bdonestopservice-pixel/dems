'use client'

import { useState, useEffect, useCallback, useMemo } from 'react'
import Link from 'next/link'
import { Plus, Search, Pencil, Users, Calendar, AlertCircle, CheckCircle2, Trash2, Loader2, RotateCcw, X, Send } from 'lucide-react'
import { Topbar } from '@/components/layout/Topbar'
import { formatThaiDate, todayLocal } from '@/lib/utils'
import { compareWorkdayShift } from '@/lib/namelist'
import { EditPlanModal } from '@/components/planning/EditPlanModal'
import { DeletePlanModal } from '@/components/planning/DeletePlanModal'
import { DateInput } from '@/components/ui/DateInput'
import { WarehouseSelect } from '@/components/ui/WarehouseSelect'
import { ShiftSelect } from '@/components/ui/ShiftSelect'
import { broadcastRealtime } from '@/lib/realtime'
import { useRealtimeListener, useRealtimeSession } from '@/components/providers/RealtimeProvider'
import { useWarehouses } from '@/components/providers/WarehouseProvider'
import type { AuthSession, Plan, Warehouse } from '@/types'

interface PlanningOverviewClientProps {
  session: AuthSession
  initialDate?: string
  initialWarehouse?: string
}

function sortPlansByWorkdayShift(list: Plan[]): Plan[] {
  return [...list].sort((a, b) => {
    // 1. ถ้าดูหลายวัน เรียงตามวันที่ล่าสุดก่อน (DESC)
    if (a.date !== b.date) {
      return (b.date || '').localeCompare(a.date || '')
    }
    // 2. ในวันเดียวกัน เรียงตามรอบวันทำงานแบบเดียวกับ Namelist และหน้ารายงาน (06:00 → 05:59 ของอีกวัน)
    const shiftCmp = compareWorkdayShift(a.shift_start, a.shift_end, b.shift_start, b.shift_end)
    if (shiftCmp !== 0) {
      return shiftCmp
    }
    // 3. หากกะเวลาเดียวกัน เรียงตามชื่อแผนก
    return (a.department_name || '').localeCompare(b.department_name || '', 'th')
  })
}

export function PlanningOverviewClient({
  session: initialSession,
  initialDate,
  initialWarehouse,
}: PlanningOverviewClientProps) {
  const { session } = useRealtimeSession()
  const [plans, setPlans] = useState<Plan[]>([])
  const [warehouses, setWarehouses] = useState<Warehouse[]>([])
  const [loading, setLoading] = useState(true)
  const [stats, setStats] = useState({ total_plans: 0, completed_plans: 0, total_missing: 0 })

  // Filters
  const [selectedWarehouse, setSelectedWarehouse] = useState<string>(initialWarehouse || 'all')
  const [selectedShift, setSelectedShift] = useState<string>('all')
  const [selectedDate, setSelectedDate] = useState<string>(initialDate || todayLocal())
  const [searchTerm, setSearchTerm] = useState<string>('')
  const [debouncedSearch, setDebouncedSearch] = useState<string>('')
  const [availableShifts, setAvailableShifts] = useState<{ id: string; label: string; shift_start?: string; shift_end?: string }[]>([])

  // ตัวเลือกกะสำหรับ Filter: มีเฉพาะ "ทุกกะ" + กะที่มีอยู่จริงของวันนั้นๆ เรียงตามรอบวันทำงาน (06:00 → 05:59 ของอีกวัน)
  const shiftOptions = useMemo(() => {
    // แหล่งที่มาของกะที่มีอยู่จริงของวันนั้นๆ (จาก availableShifts ที่ API ส่งมา หรือจาก plans ปัจจุบัน)
    const rawList = availableShifts.length > 0
      ? availableShifts
      : Array.from(
          new Set(
            plans
              .filter((p) => p.shift_start && p.shift_end)
              .map((p) => `${p.shift_start}-${p.shift_end}`)
          )
        ).map((key) => {
          const [start, end] = key.split('-')
          const sample = plans.find((p) => p.shift_start === start && p.shift_end === end)
          const type = sample?.shift_type || 'D'
          const typeLabel = type === 'N' ? 'Night' : type === 'H' ? 'Half' : 'Day'
          return {
            id: key,
            label: `${start}–${end} (${typeLabel})`,
            shift_start: start,
            shift_end: end,
          }
        })

    // เรียงกะตามรอบวันทำงานจริง (กะแรก 06:00 → กะสุดท้าย 05:59 ของอีกวัน)
    const sortedShifts = [...rawList].sort((a, b) =>
      compareWorkdayShift(a.shift_start, a.shift_end, b.shift_start, b.shift_end)
    )

    return [
      { id: 'all', label: 'ทุกกะ' },
      ...sortedShifts.map((s) => ({ id: s.id, label: s.label })),
    ]
  }, [availableShifts, plans])

  // รีเซ็ต selectedShift เป็น 'all' หากกะที่เลือกไว้เดิมไม่มีอยู่ในวันนั้นๆ
  useEffect(() => {
    if (selectedShift !== 'all' && !shiftOptions.some((o) => o.id === selectedShift)) {
      setSelectedShift('all')
    }
  }, [shiftOptions, selectedShift])

  // Debounce search input เพื่อลดการยิง API ถี่เกินไปขณะกำลังพิมพ์
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchTerm)
    }, 300)
    return () => clearTimeout(timer)
  }, [searchTerm])

  // Edit & Delete Modal State
  const [editingPlan, setEditingPlan] = useState<Plan | null>(null)
  const [planToDelete, setPlanToDelete] = useState<Plan | null>(null)
  const [deletingPlanId, setDeletingPlanId] = useState<string | null>(null)
  const [feedbackMsg, setFeedbackMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const handlePlanUpdated = (updatedPlan: any) => {
    setPlans((prev) =>
      sortPlansByWorkdayShift(
        prev.map((item) => (item.id === updatedPlan.id ? { ...item, ...updatedPlan } : item))
      )
    )
    setFeedbackMsg({ type: 'success', text: 'แก้ไขข้อมูลแพลนเรียบร้อยแล้ว' })
    setTimeout(() => setFeedbackMsg(null), 3000)
    broadcastRealtime('plan-updated')
    fetchPlans(true)
  }

  const handleConfirmDeletePlan = async () => {
    if (!planToDelete) return
    const p = planToDelete
    setDeletingPlanId(p.id)
    try {
      const res = await fetch(`/api/plans/${p.id}`, { method: 'DELETE' })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || 'ไม่สามารถลบแพลนได้')
      }

      setPlans((prev) => prev.filter((item) => item.id !== p.id))
      setFeedbackMsg({ type: 'success', text: `ลบแพลน ${p.department_name} เรียบร้อยแล้ว` })
      setTimeout(() => setFeedbackMsg(null), 3000)
      broadcastRealtime('plan-updated')
      setPlanToDelete(null)
      fetchPlans(true)
    } catch (err: any) {
      setFeedbackMsg({ type: 'error', text: err.message || 'เกิดข้อผิดพลาดในการลบแพลน' })
      setTimeout(() => setFeedbackMsg(null), 4000)
    } finally {
      setDeletingPlanId(null)
    }
  }

  // Permitted warehouses for current user
  const isSuperAdmin = session.role === 'super_admin'
  const userWarehouses = session.warehouses || []

  const { warehouses: allWarehouses } = useWarehouses()

  // Load warehouses list (จาก In-Memory Cache 0ms)
  useEffect(() => {
    if (isSuperAdmin) {
      setWarehouses(allWarehouses)
    } else {
      setWarehouses(allWarehouses.filter((w) => userWarehouses.includes(w.id)))
    }
  }, [isSuperAdmin, allWarehouses, userWarehouses])

  // Fetch plans (รองรับ silent update เบื้องหลัง เพื่อไม่ให้เกิด Layout Shift หรือกระพริบหน้าจอ)
  const fetchPlans = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
    }
    try {
      const params = new URLSearchParams()
      if (selectedWarehouse && selectedWarehouse !== 'all') {
        params.set('warehouse', selectedWarehouse)
      }
      if (selectedShift && selectedShift !== 'all') {
        params.set('shift', selectedShift)
      }
      if (selectedDate) {
        params.set('date', selectedDate)
      }
      if (debouncedSearch.trim()) {
        params.set('search', debouncedSearch.trim())
      }

      const res = await fetch(`/api/plans?${params.toString()}`, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache' },
      })
      if (!res.ok) throw new Error('Failed to fetch plans')
      const data = await res.json()
      setPlans(sortPlansByWorkdayShift(data.plans || []))
      setStats(data.stats || { total_plans: 0, completed_plans: 0, total_missing: 0 })
      if (Array.isArray(data.available_shifts)) {
        setAvailableShifts(data.available_shifts)
      }
    } catch (err) {
      console.error(err)
    } finally {
      if (!silent) {
        setLoading(false)
      }
    }
  }, [selectedWarehouse, selectedShift, selectedDate, debouncedSearch])

  useEffect(() => {
    fetchPlans()
  }, [fetchPlans])

  // โหลดข้อมูลแพลนใหม่ทันทีเมื่อมีการอัปเดตแบบ Realtime (อัปเดตแบบเงียบๆ ไม่กระพริบหน้าจอ)
  useRealtimeListener(['plan-updated', 'plan-roster-updated'], () => {
    fetchPlans(true)
  })

  return (
    <>
      <Topbar
        session={session}
        title="จัดแพลนพนักงาน"
        subtitle="วางแผนจำนวนคนที่ต้องการ แยกตามวันที่ กะ และแผนก แล้วเพิ่มพนักงานให้ครบตามแพลน"
      />

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 lg:px-8 pt-2 pb-10">
        {/* Filter & Action Bar */}
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3 mb-6">
          {/* Left filters */}
          <div className="grid grid-cols-2 sm:flex sm:flex-1 sm:flex-wrap lg:flex-nowrap items-center gap-2 min-w-0">
            {/* Date filter */}
            <div className="w-full sm:w-auto sm:flex-shrink-0">
              <DateInput
                value={selectedDate}
                onChange={(val) => setSelectedDate(val)}
                clearable={true}
                placeholder="วว/ดด/ปปปป"
                title="กรองตามวันที่ (วัน/เดือน/ปี)"
                className="w-full sm:w-auto"
              />
            </div>

            {/* Warehouse filter */}
            <div className="w-full sm:w-auto sm:flex-shrink-0">
              <WarehouseSelect
                value={selectedWarehouse}
                onChange={(val) => {
                  setSelectedWarehouse(val)
                  setSelectedShift('all')
                }}
                warehouses={warehouses}
                allLabel="ทุกคลัง"
              />
            </div>

            {/* Shift filter */}
            <div className="col-span-2 sm:col-span-1 w-full sm:w-auto sm:flex-shrink-0">
              <ShiftSelect
                value={selectedShift}
                onChange={(val) => setSelectedShift(val)}
                options={shiftOptions}
                allLabel="ทุกกะ"
              />
            </div>

            {/* Department search */}
            <div className="col-span-2 sm:col-span-1 relative w-full sm:w-auto sm:flex-1 sm:min-w-[130px] sm:max-w-[240px]">
              <Search className="w-4 h-4 text-[#9AA5B8] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="ค้นหาแผนก..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full bg-white border border-[#E1E6EF] text-[#16233D] placeholder-[#9AA5B8] text-sm sm:text-xs rounded-xl pl-9 pr-8 py-2.5 min-h-[40px] sm:min-h-0 focus:outline-none focus:ring-2 focus:ring-[#2E6FE0] shadow-2xs transition-all"
              />
              {searchTerm && (
                <button
                  type="button"
                  onClick={() => setSearchTerm('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#9AA5B8] hover:text-[#5B6B85] p-0.5 rounded-full hover:bg-gray-100 transition-colors cursor-pointer"
                  title="ล้างข้อความค้นหา"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Clear filters button if active */}
            {(selectedDate || selectedWarehouse !== 'all' || selectedShift !== 'all' || searchTerm) && (
              <button
                type="button"
                onClick={() => {
                  setSelectedDate('')
                  setSelectedWarehouse('all')
                  setSelectedShift('all')
                  setSearchTerm('')
                }}
                className="col-span-2 sm:col-span-1 inline-flex items-center justify-center gap-1.5 text-xs text-[#5B6B85] hover:text-[#E5484D] bg-white hover:bg-[#FCE8E8] border border-[#E1E6EF] hover:border-[#F87171]/40 font-medium px-2.5 py-2.5 min-h-[40px] sm:min-h-0 rounded-xl shadow-2xs transition-all whitespace-nowrap cursor-pointer select-none flex-shrink-0"
                title="ล้างค่าตัวกรองทั้งหมด"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>ล้างตัวกรอง</span>
              </button>
            )}
          </div>

          {/* Right Summary Stats & Create Button */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between sm:justify-end gap-2.5 w-full xl:w-auto flex-shrink-0">
            <div className="text-xs text-[#5B6B85] font-medium flex flex-wrap items-center justify-center sm:justify-start min-h-[38px] px-3 py-1.5 rounded-xl bg-[#F8FAFC] border border-[#E1E6EF] sm:whitespace-nowrap">
              {loading && stats.total_plans === 0 ? (
                <div className="h-3.5 bg-gray-200/80 rounded w-44 animate-pulse" />
              ) : (
                <>
                  ทั้งหมด <span className="font-bold text-[#16233D] mx-1">{stats.total_plans}</span> แพลน · ครบ{' '}
                  <span className="font-bold text-[#2E9E5B] mx-1">{stats.completed_plans}</span> · ส่งแล้ว{' '}
                  <span className="font-bold text-[#2E6FE0] mx-1">
                    {plans.filter((p) => (p.current_count || 0) > 0 && (p.sent_count || 0) >= (p.current_count || 0)).length}/{stats.total_plans}
                  </span>{' '}
                  · ขาด <span className="font-bold text-[#E5484D] mx-1">{stats.total_missing}</span> คน
                </>
              )}
            </div>

            <Link
              href="/planning/new"
              className="bg-[#2E6FE0] hover:bg-[#2558B8] text-white text-xs font-semibold px-4 py-2.5 rounded-xl shadow-sm hover:shadow transition-all flex items-center justify-center gap-1.5 whitespace-nowrap w-full sm:w-auto"
            >
              <Plus className="w-4 h-4" />
              สร้างแพลนใหม่
            </Link>
          </div>
        </div>

        {/* Feedback Toast Banner */}
        {feedbackMsg && (
          <div
            className={`mb-5 p-3.5 rounded-xl border flex items-center gap-2.5 text-xs font-semibold animate-in fade-in ${
              feedbackMsg.type === 'success'
                ? 'bg-[#E7F6ED] border-[#2E9E5B] text-[#2E9E5B]'
                : 'bg-[#FCE8E8] border-[#F87171] text-[#E5484D]'
            }`}
          >
            {feedbackMsg.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 flex-shrink-0" />
            )}
            <span>{feedbackMsg.text}</span>
          </div>
        )}

        {/* Loading State with Exact Card Dimensions (Prevents Layout Shift) */}
        {loading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {[1, 2, 3, 4, 5, 6, 7, 8].map((i) => (
              <div
                key={i}
                className="bg-white rounded-2xl border border-[#E1E6EF] p-5 shadow-sm animate-pulse min-h-[254px] flex flex-col justify-between"
              >
                <div>
                  <div className="flex justify-between items-center">
                    <div className="h-4 bg-gray-200 rounded w-24"></div>
                    <div className="flex gap-1">
                      <div className="h-7 w-7 bg-gray-100 rounded-lg"></div>
                      <div className="h-7 w-7 bg-gray-100 rounded-lg"></div>
                    </div>
                  </div>
                  <div className="mt-2">
                    <div className="h-5 bg-gray-200 rounded w-36 mb-1.5"></div>
                    <div className="h-3 bg-gray-100 rounded w-28"></div>
                    <div className="h-1.5 bg-gray-100 rounded-full w-full mt-4"></div>
                    <div className="flex justify-between items-center mt-3">
                      <div className="h-4 bg-gray-200 rounded w-20"></div>
                      <div className="h-5 bg-gray-100 rounded-full w-14"></div>
                    </div>
                  </div>
                </div>
                <div className="h-9 bg-gray-100 rounded-xl w-full mt-4"></div>
              </div>
            ))}
          </div>
        ) : plans.length === 0 ? (
          /* Empty State */
          <div className="bg-white rounded-2xl border border-[#E1E6EF] p-12 text-center max-w-lg mx-auto mt-10 shadow-sm">
            <div className="w-14 h-14 bg-[#EEF3FC] rounded-full flex items-center justify-center mx-auto text-[#2E6FE0] mb-4">
              <Calendar className="w-7 h-7" />
            </div>
            <h3 className="text-base font-bold text-[#16233D]">ยังไม่มีรายการแพลนพนักงาน</h3>
            <p className="text-xs text-[#5B6B85] mt-1.5 max-w-sm mx-auto">
              ยังไม่มีแพลนที่ตรงกับเงื่อนไขที่เลือก คุณสามารถกดปุ่มสร้างแพลนใหม่เพื่อเริ่มวางแผนจำนวนคนในแต่ละกะ
            </p>
            <div className="mt-6">
              <Link
                href="/planning/new"
                className="inline-flex items-center gap-1.5 bg-[#2E6FE0] hover:bg-[#2558B8] text-white text-xs font-semibold px-4 py-2.5 rounded-xl shadow-sm transition-all"
              >
                <Plus className="w-4 h-4" />
                สร้างแพลนใหม่
              </Link>
            </div>
          </div>
        ) : (
          /* Grid of Plan Cards */
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {plans.map((p) => {
              const current = p.current_count || 0
              const sentCount = p.sent_count || 0
              const required = p.required_count || 0
              const isFull = (current >= required && required > 0) || current >= 500
              const isZero = current === 0
              const missing = Math.max(0, required - current)
              const percent = required > 0 ? Math.min(100, Math.round((current / required) * 100)) : 0
              const shiftType = p.shift_type || 'D'
              const isAllSent = current > 0 && sentCount >= current
              const isPartialSent = sentCount > 0 && sentCount < current

              const progressColor = isFull
                ? 'bg-[#2E9E5B]'
                : isZero
                ? 'bg-[#E5484D]'
                : 'bg-[#EAB308]'

              return (
                <div
                  key={p.id}
                  className="bg-white rounded-2xl border border-[#E1E6EF] p-5 shadow-sm hover:shadow-md transition-all flex flex-col justify-between"
                >
                  {/* Card Header: Date & Actions (Edit + Delete) */}
                  <div>
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-[#5B6B85]">
                        {formatThaiDate(p.date)}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setEditingPlan(p)}
                          title="แก้ไขแผนก / กะ / รายละเอียดแพลน"
                          className="w-7 h-7 flex items-center justify-center rounded-lg text-[#5B6B85] hover:text-[#2E6FE0] hover:bg-[#EEF3FC] border border-transparent hover:border-[#E1E6EF] transition-colors"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={() => setPlanToDelete(p)}
                          disabled={deletingPlanId === p.id}
                          title="ลบแพลนนี้"
                          className="w-7 h-7 flex items-center justify-center rounded-lg text-[#9AA5B8] hover:text-[#E5484D] hover:bg-[#FCE8E8] border border-transparent hover:border-[#F87171]/40 transition-colors disabled:opacity-50 cursor-pointer"
                        >
                          {deletingPlanId === p.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-[#E5484D]" />
                          ) : (
                            <Trash2 className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Department Title */}
                    <h3 className="text-base font-bold text-[#16233D] mt-2 tracking-tight line-clamp-1">
                      {p.department_name}
                    </h3>

                    {/* Warehouse & Prominent Shift Time */}
                    <div className="flex flex-wrap items-center gap-2 mt-1.5">
                      <span className="text-xs font-semibold text-[#5B6B85] bg-[#F4F6FA] border border-[#E1E6EF] px-2 py-0.5 rounded-md">
                        {p.warehouse}
                      </span>
                      {p.shift_start && p.shift_end && (
                        <span
                          className={`inline-flex items-center gap-1 text-sm font-bold tabular-nums px-2.5 py-0.5 rounded-lg border ${
                            shiftType === 'N'
                              ? 'bg-[#EEF2FF] text-[#3730A3] border-[#C7D2FE]'
                              : shiftType === 'H'
                              ? 'bg-[#E0F2FE] text-[#0369A1] border-[#BAE6FD]'
                              : 'bg-[#FEF3E2] text-[#B45F17] border-[#FDE68A]'
                          }`}
                        >
                          {p.shift_start}–{p.shift_end}
                          <span className="text-[11px] font-semibold opacity-80">
                            ({shiftType === 'N' ? 'Night' : shiftType === 'H' ? 'Half' : 'Day'})
                          </span>
                        </span>
                      )}
                    </div>

                    {/* Progress Bar */}
                    <div className="h-1.5 w-full bg-[#E1E6EF] rounded-full overflow-hidden mt-4">
                      <div
                        className={`h-full ${progressColor} transition-all duration-300 rounded-full`}
                        style={{ width: `${percent}%` }}
                      />
                    </div>

                    {/* Count & Status Badge */}
                    <div className="flex items-center justify-between mt-3">
                      <span className="text-xs font-bold text-[#16233D] tabular-nums">
                        {current} / {required} คน
                      </span>

                      {isFull ? (
                        <span className="inline-flex items-center text-[11px] font-semibold text-[#2E9E5B] bg-[#E7F6ED] px-2 py-0.5 rounded-full">
                          ครบแล้ว
                        </span>
                      ) : isZero ? (
                        <span className="inline-flex items-center text-[11px] font-semibold text-[#E5484D] bg-[#FCE8E8] px-2 py-0.5 rounded-full">
                          ยังไม่มีคนเลย
                        </span>
                      ) : (
                        <span className="inline-flex items-center text-[11px] font-semibold text-[#B45F17] bg-[#FEF3E2] px-2 py-0.5 rounded-full">
                          ขาด {missing}
                        </span>
                      )}
                    </div>

                    {/* Namelist Send Status Pill */}
                    <div className="mt-2.5">
                      {isAllSent ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#16A34A] bg-[#DCFCE7] border border-[#BBF7D0] px-2.5 py-0.5 rounded-full tabular-nums">
                          <CheckCircle2 className="w-3 h-3 flex-shrink-0" />
                          ส่ง Namelist แล้ว {sentCount}/{current}
                        </span>
                      ) : isPartialSent ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#2E6FE0] bg-[#EEF3FC] border border-[#BFDBFE] px-2.5 py-0.5 rounded-full tabular-nums">
                          <Send className="w-3 h-3 flex-shrink-0" />
                          ส่ง Namelist แล้ว {sentCount}/{current}
                        </span>
                      ) : current > 0 ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#B45F17] bg-[#FEF3E2] border border-[#FDE68A] px-2.5 py-0.5 rounded-full tabular-nums">
                          <Send className="w-3 h-3 flex-shrink-0" />
                          รอส่ง Namelist (0/{current})
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#9AA5B8] bg-[#F4F6FA] border border-[#E1E6EF] px-2.5 py-0.5 rounded-full">
                          ยังไม่ได้ส่ง Namelist
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Bottom Action Buttons */}
                  <div className="mt-4">
                    {isFull ? (
                      <Link
                        href={`/planning/${p.id}`}
                        className="w-full block text-center py-2 px-3 rounded-xl text-xs font-semibold border border-[#E1E6EF] text-[#5B6B85] hover:bg-[#F4F6FA] hover:text-[#16233D] transition-colors"
                      >
                        ดูรายละเอียดหน้ารายชื่อ ({current} คน)
                      </Link>
                    ) : (
                      <div className="grid grid-cols-2 gap-2">
                        <Link
                          href={`/planning/${p.id}`}
                          title="ดูรายละเอียดหน้ารายชื่อแพลน"
                          className="w-full block text-center py-2 px-2 rounded-xl text-xs font-semibold border border-[#E1E6EF] text-[#5B6B85] hover:bg-[#F4F6FA] hover:text-[#16233D] transition-colors"
                        >
                          ดูรายละเอียด
                        </Link>
                        <Link
                          href={`/planning/${p.id}/add`}
                          title="เพิ่มพนักงานเข้าแพลน"
                          className={`w-full block text-center py-2 px-2 rounded-xl text-xs font-semibold border transition-colors ${
                            isZero
                              ? 'border-[#F87171] bg-white text-[#E5484D] hover:bg-[#FCE8E8]'
                              : 'border-[#2E6FE0] bg-white text-[#2E6FE0] hover:bg-[#EEF3FC]'
                          }`}
                        >
                          + เพิ่มพนักงาน
                        </Link>
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Edit Plan Modal */}
      <EditPlanModal
        isOpen={Boolean(editingPlan)}
        onClose={() => setEditingPlan(null)}
        plan={editingPlan}
        onUpdated={handlePlanUpdated}
      />

      {/* Delete Plan Confirmation Modal (Mockup 2) */}
      <DeletePlanModal
        isOpen={Boolean(planToDelete)}
        plan={planToDelete}
        onClose={() => setPlanToDelete(null)}
        onConfirm={handleConfirmDeletePlan}
        loading={Boolean(deletingPlanId)}
      />
    </>
  )
}
