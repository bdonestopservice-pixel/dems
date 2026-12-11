'use client'

import { useState, useEffect, useCallback, useMemo } from 'react'
import { Search, Plus, Pencil, Trash2, ChevronDown, Eye, EyeOff, Copy, Check } from 'lucide-react'
import { cn, getInitials } from '@/lib/utils'
import { broadcastRealtime } from '@/lib/realtime'
import { useRealtimeListener, useRealtimeSession } from '@/components/providers/RealtimeProvider'
import { useWarehouses } from '@/components/providers/WarehouseProvider'
import { WarehouseSelect } from '@/components/ui/WarehouseSelect'
import { isSuperAdminSession } from '@/lib/auth/user-management-auth'
import type { AuthSession, SystemUser } from '@/types'
import { AddUserModal } from './AddUserModal'
import { EditUserModal } from './EditUserModal'

const ROLE_SECTIONS = [
  {
    role: 'super_admin' as const,
    title: 'Super Admin',
    subtitle: 'ผู้ดูแลระบบสูงสุด · เข้าถึงได้ทุกคลัง',
    badgeCls: 'bg-[#EEF3FC] text-[#2558B8]',
    dotCls: 'bg-[#2E6FE0]',
  },
  {
    role: 'admin' as const,
    title: 'Admin',
    subtitle: 'ผู้ดูแลคลังสินค้า · จัดแพลนและส่ง Namelist',
    badgeCls: 'bg-[#F1F5F9] text-[#334155]',
    dotCls: 'bg-[#64748B]',
  },
  {
    role: 'payroll' as const,
    title: 'Payroll',
    subtitle: 'ฝ่ายค่าจ้าง · ตรวจใบลงเวลาและส่งออกรายงาน',
    badgeCls: 'bg-[#F5F3FF] text-[#7C3AED]',
    dotCls: 'bg-[#7C3AED]',
  },
]

interface UserManagementClientProps {
  initialSession: AuthSession
}

export function UserManagementClient({ initialSession }: UserManagementClientProps) {
  const { session: liveSession } = useRealtimeSession()
  const activeSession = liveSession?.userId ? liveSession : initialSession
  const isSuperAdmin = isSuperAdminSession(activeSession)
  const currentUserId = activeSession.userId
  const permittedWarehouses = useMemo(
    () => (Array.isArray(activeSession.warehouses) ? activeSession.warehouses : []),
    [activeSession.warehouses]
  )
  const permittedWarehousesKey = permittedWarehouses.join(',')

  const { warehouses: allWarehouses } = useWarehouses()
  const availableWarehouses = useMemo(
    () =>
      isSuperAdmin
        ? allWarehouses
        : allWarehouses.filter((w) => permittedWarehouses.includes(w.id)),
    [isSuperAdmin, allWarehouses, permittedWarehouses]
  )

  const [users, setUsers] = useState<SystemUser[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [roleFilter, setRoleFilter] = useState<string>('all')
  const [warehouseFilter, setWarehouseFilter] = useState<string>('all')
  const [showAddModal, setShowAddModal] = useState(false)
  const [editingUser, setEditingUser] = useState<SystemUser | null>(null)
  const [showRoleDropdown, setShowRoleDropdown] = useState(false)
  const [revealedPasswords, setRevealedPasswords] = useState<Record<string, boolean>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const fetchUsers = useCallback(async () => {
    setLoading(true)
    const res = await fetch('/api/users', { cache: 'no-store' })
    if (res.ok) {
      const data = await res.json()
      setUsers(data.users || [])
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    fetchUsers()
  }, [fetchUsers, permittedWarehousesKey])

  // อัปเดตข้อมูลผู้ใช้งานในตารางทันทีแบบ Realtime
  useRealtimeListener('user-updated', () => {
    fetchUsers()
  })

  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim()
    return users.filter((u) => {
      if (!isSuperAdmin && u.role !== 'admin') return false
      const matchSearch =
        !q ||
        u.name.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q)
      const matchRole = !isSuperAdmin || roleFilter === 'all' || u.role === roleFilter
      const matchWarehouse =
        warehouseFilter === 'all' ||
        (Array.isArray(u.warehouses) && u.warehouses.includes(warehouseFilter))
      return matchSearch && matchRole && matchWarehouse
    })
  }, [users, isSuperAdmin, search, roleFilter, warehouseFilter])

  const groupedSections = useMemo(() => {
    return ROLE_SECTIONS.map((sec) => ({
      ...sec,
      users: filtered.filter((u) => u.role === sec.role),
    })).filter((sec) => sec.users.length > 0)
  }, [filtered])

  async function handleDelete(user: SystemUser) {
    if (!confirm(`ลบบัญชี "${user.name}" ออกจากระบบ?`)) return
    const res = await fetch(`/api/users/${user.id}`, { method: 'DELETE' })
    if (res.ok) {
      broadcastRealtime('user-updated', { userId: user.id, is_active: false })
      setUsers((prev) => prev.filter((u) => u.id !== user.id))
    } else {
      const data = await res.json()
      alert(data.error || 'เกิดข้อผิดพลาด')
    }
  }

  const roleOptions = [
    { value: 'all', label: 'ทุก Role' },
    { value: 'super_admin', label: 'Super Admin' },
    { value: 'admin', label: 'Admin' },
    { value: 'payroll', label: 'Payroll' },
  ]

  return (
    <>
      {/* Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 sm:gap-3 mb-5">
        {/* Search */}
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#9AA5B8]" />
          <input
            type="text"
            placeholder="ค้นหาชื่อหรืออีเมล"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="input pl-10"
          />
        </div>

        <div className="grid grid-cols-2 sm:flex sm:items-center gap-2 sm:gap-2.5">
          {/* Warehouse filter */}
          {(isSuperAdmin || availableWarehouses.length > 1) && (
            <WarehouseSelect
              value={warehouseFilter}
              onChange={(val) => setWarehouseFilter(val)}
              warehouses={availableWarehouses}
              allLabel="ทุกคลัง"
              title="กรองตามคลัง/สาขา"
              className="text-sm sm:text-sm py-2.5"
            />
          )}

          {/* Role filter — แสดงเฉพาะ Super Admin เท่านั้น */}
          {isSuperAdmin && (
            <div className="relative flex-1 sm:flex-none">
              <button
                onClick={() => setShowRoleDropdown(!showRoleDropdown)}
                className="btn-secondary gap-2 w-full sm:w-auto sm:min-w-[120px] justify-between min-h-[40px] sm:min-h-0"
              >
                {roleOptions.find((r) => r.value === roleFilter)?.label || 'ทุก Role'}
                <ChevronDown size={14} />
              </button>
              {showRoleDropdown && (
                <div className="absolute top-full mt-1 left-0 sm:left-auto sm:right-0 bg-white border border-gray-200 rounded-lg shadow-lg z-20 min-w-[140px] py-1">
                  {roleOptions.map((opt) => (
                    <button
                      key={opt.value}
                      onClick={() => {
                        setRoleFilter(opt.value)
                        setShowRoleDropdown(false)
                      }}
                      className={cn(
                        'w-full text-left px-3 py-2 text-sm hover:bg-gray-50 transition-colors',
                        roleFilter === opt.value && 'text-blue-600 font-medium bg-blue-50'
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Add user */}
          <button
            onClick={() => setShowAddModal(true)}
            className="col-span-2 sm:col-span-1 btn-primary flex-1 sm:flex-none whitespace-nowrap"
          >
            <Plus size={16} />
            {isSuperAdmin ? 'เพิ่มผู้ใช้งานใหม่' : 'เพิ่ม Admin ใหม่'}
          </button>
        </div>
      </div>

      {/* Grouped User Tables (Super Admin / Admin / Payroll) */}
      {loading ? (
        <div className="card p-12 text-center text-[#9AA5B8] text-sm">
          กำลังโหลด...
        </div>
      ) : groupedSections.length === 0 ? (
        <div className="card p-12 text-center text-[#9AA5B8] text-sm">
          ไม่พบผู้ใช้งานตามเงื่อนไขที่เลือก
        </div>
      ) : (
        <div className="space-y-5">
          {groupedSections.map((section) => (
            <div key={section.role} className="card overflow-hidden">
              {/* Section Header */}
              <div className="px-4 sm:px-6 py-3 bg-[#FAFBFD] border-b border-[#E1E6EF] flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className={cn('w-2.5 h-2.5 rounded-full flex-shrink-0', section.dotCls)} />
                  <h2 className="text-sm font-bold text-[#16233D] whitespace-nowrap">
                    {section.title}
                  </h2>
                  <span className={cn('text-[11px] font-semibold px-2.5 py-0.5 rounded-full whitespace-nowrap', section.badgeCls)}>
                    {section.users.length} คน
                  </span>
                </div>
                <span className="hidden sm:inline text-xs text-[#5B6B85] truncate">
                  {section.subtitle}
                </span>
              </div>

              <div className="table-container">
                <table className="table">
                  <thead>
                    <tr className="border-b border-[#E1E6EF]">
                      <th className="py-3 px-6 font-semibold text-xs text-[#5B6B85]">ผู้ใช้งาน</th>
                      <th className="py-3 px-6 font-semibold text-xs text-[#5B6B85]">Role</th>
                      <th className="py-3 px-6 font-semibold text-xs text-[#5B6B85]">คลัง/สาขา</th>
                      <th className="py-3 px-6 font-semibold text-xs text-[#5B6B85]">รหัสผ่าน</th>
                      <th className="py-3 px-6 font-semibold text-xs text-[#5B6B85]">สถานะ</th>
                      <th className="py-3 px-6 font-semibold text-xs text-[#5B6B85] w-24"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E1E6EF]">
                    {section.users.map((user) => {
                      const isSelf = user.id === currentUserId
                      return (
                        <tr key={user.id} className="hover:bg-[#F4F6FA]/50 transition-colors">
                          {/* User info */}
                          <td className="py-4 px-6">
                            <div className="flex items-center gap-3">
                              <div
                                className={cn(
                                  'w-10 h-10 rounded-full flex items-center justify-center text-white text-xs font-bold flex-shrink-0 shadow-sm',
                                  user.role === 'super_admin' || isSelf ? 'bg-[#2E6FE0]' : 'bg-[#9AA5B8]'
                                )}
                              >
                                {getInitials(user.name)}
                              </div>
                              <div>
                                <div className="font-semibold text-sm text-[#16233D] flex items-center gap-1.5">
                                  {user.name}
                                  {isSelf && (
                                    <span className="text-xs text-[#2558B8] font-medium">(คุณ)</span>
                                  )}
                                </div>
                                <div className="text-xs text-[#5B6B85] mt-0.5">{user.email}</div>
                              </div>
                            </div>
                          </td>

                          {/* Role */}
                          <td className="py-4 px-6 whitespace-nowrap">
                            {user.role === 'super_admin' ? (
                              <span className="inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-[#EEF3FC] text-[#2558B8] whitespace-nowrap">
                                Super Admin
                              </span>
                            ) : user.role === 'admin' ? (
                              <span className="inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-[#F1F5F9] text-[#334155] whitespace-nowrap">
                                Admin
                              </span>
                            ) : (
                              <span className="inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-[#F5F3FF] text-[#7C3AED] whitespace-nowrap">
                                Payroll
                              </span>
                            )}
                          </td>

                          {/* Warehouses */}
                          <td className="py-4 px-6">
                            <div className="flex flex-wrap gap-1.5">
                              {user.role === 'super_admin' ? (
                                <span className="text-xs font-normal text-[#5B6B85]">ทุกคลัง</span>
                              ) : user.warehouses?.length > 0 ? (
                                user.warehouses.map((w) => (
                                  <span
                                    key={w}
                                    className="text-xs bg-white text-[#16233D] border border-[#E1E6EF] px-2.5 py-0.5 rounded-md font-medium"
                                  >
                                    {w}
                                  </span>
                                ))
                              ) : (
                                <span className="text-[#9AA5B8] text-xs">—</span>
                              )}
                            </div>
                          </td>

                          {/* Password */}
                          <td className="py-4 px-6 whitespace-nowrap">
                            {user.plain_password ? (
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono text-xs text-[#16233D] bg-[#F4F6FA] border border-[#E1E6EF] px-2.5 py-1 rounded-md min-w-[70px] text-center select-all">
                                  {revealedPasswords[user.id] ? user.plain_password : '••••••••'}
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setRevealedPasswords((prev) => ({
                                      ...prev,
                                      [user.id]: !prev[user.id],
                                    }))
                                  }
                                  className="p-1.5 rounded-lg text-[#5B6B85] hover:text-[#2E6FE0] hover:bg-[#EEF3FC] border border-[#E1E6EF] transition-colors cursor-pointer"
                                  title={revealedPasswords[user.id] ? 'ซ่อนรหัสผ่าน' : 'ดูรหัสผ่าน'}
                                >
                                  {revealedPasswords[user.id] ? <EyeOff size={13} /> : <Eye size={13} />}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (user.plain_password) {
                                      navigator.clipboard.writeText(user.plain_password)
                                      setCopiedId(user.id)
                                      setTimeout(() => setCopiedId(null), 1500)
                                    }
                                  }}
                                  className="p-1.5 rounded-lg text-[#5B6B85] hover:text-[#2E9E5B] hover:bg-[#E7F6ED] border border-[#E1E6EF] transition-colors cursor-pointer"
                                  title="คัดลอกรหัสผ่าน"
                                >
                                  {copiedId === user.id ? (
                                    <Check size={13} className="text-[#2E9E5B]" />
                                  ) : (
                                    <Copy size={13} />
                                  )}
                                </button>
                              </div>
                            ) : (
                              <span
                                className="text-xs text-[#9AA5B8] italic"
                                title="ยังไม่ได้บันทึกรหัสผ่านเดิม สามารถกดแก้ไขเพื่อสร้างรหัสใหม่ได้"
                              >
                                —
                              </span>
                            )}
                          </td>

                          {/* Status */}
                          <td className="py-4 px-6">
                            {user.is_active ? (
                              <span className="inline-flex items-center px-3 py-0.5 rounded-full text-xs font-semibold bg-[#E7F6ED] text-[#2E9E5B]">
                                Active
                              </span>
                            ) : (
                              <span className="inline-flex items-center px-3 py-0.5 rounded-full text-xs font-semibold bg-[#FCE8E8] text-[#E5484D]">
                                Inactive
                              </span>
                            )}
                          </td>

                          {/* Actions */}
                          <td className="py-4 px-6">
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                onClick={() => setEditingUser(user)}
                                className="p-1.5 text-[#5B6B85] hover:text-[#2558B8] hover:bg-[#EEF3FC] border border-[#E1E6EF] rounded-lg transition-colors cursor-pointer"
                                title="แก้ไข / เปลี่ยนรหัสผ่าน"
                              >
                                <Pencil size={14} />
                              </button>
                              {user.role !== 'super_admin' && !isSelf && (
                                <button
                                  onClick={() => handleDelete(user)}
                                  className="p-1.5 text-[#E5484D] hover:text-[#E5484D] hover:bg-[#FCE8E8] border border-[#E1E6EF] rounded-lg transition-colors cursor-pointer"
                                  title="ลบ"
                                >
                                  <Trash2 size={14} />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Modals */}
      {showAddModal && (
        <AddUserModal
          isSuperAdmin={isSuperAdmin}
          permittedWarehouses={permittedWarehouses}
          onClose={() => setShowAddModal(false)}
          onSuccess={(newUser) => {
            setUsers((prev) => [...prev, newUser])
            setShowAddModal(false)
          }}
        />
      )}

      {editingUser && (
        <EditUserModal
          user={editingUser}
          isSuperAdmin={isSuperAdmin}
          permittedWarehouses={permittedWarehouses}
          currentUserId={currentUserId}
          onClose={() => setEditingUser(null)}
          onSuccess={(updated) => {
            setUsers((prev) => prev.map((u) => (u.id === updated.id ? updated : u)))
            setEditingUser(null)
          }}
          onDelete={(id) => {
            setUsers((prev) => prev.filter((u) => u.id !== id))
            setEditingUser(null)
          }}
        />
      )}

      {/* Close dropdown on outside click */}
      {isSuperAdmin && showRoleDropdown && (
        <div
          className="fixed inset-0 z-10"
          onClick={() => setShowRoleDropdown(false)}
        />
      )}
    </>
  )
}
