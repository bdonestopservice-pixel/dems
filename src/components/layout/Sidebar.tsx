'use client'

import { useEffect } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import Link from 'next/link'
import {
  Home,
  User,
  Calendar,
  ClipboardList,
  Download,
  SlidersHorizontal,
  Users,
  History,
  LogOut,
  Menu,
  X,
} from 'lucide-react'
import { cn, getInitials } from '@/lib/utils'
import type { AuthSession } from '@/types'
import { LOGO_URL } from '@/lib/brand'
import { useActiveWarehouse } from '@/lib/use-active-warehouse'
import {
  canAccessUserManagement,
  isSuperAdminSession,
} from '@/lib/auth/user-management-auth'

interface SidebarProps {
  session?: AuthSession | null
  isCollapsed: boolean
  onToggle: () => void
  isMobileOpen?: boolean
  onMobileClose?: () => void
}

const mainNav = [
  { href: '/overview', label: 'ภาพรวม', icon: Home },
  { href: '/employees', label: 'ข้อมูลพนักงาน', icon: User },
  { href: '/planning', label: 'จัดแพลนพนักงาน', icon: Calendar },
  { href: '/namelist', label: 'Namelist', icon: ClipboardList },
  { href: '/reports', label: 'รายงาน', icon: Download, roles: ['super_admin', 'payroll'] },
]

const adminNav = [
  {
    href: '/dropdown-config',
    label: 'จัดการข้อมูล Dropdown',
    icon: SlidersHorizontal,
    roles: ['super_admin', 'admin', 'payroll'],
  },
  {
    href: '/user-management',
    label: 'จัดการผู้ใช้งาน',
    icon: Users,
    roles: ['super_admin'],
    badge: 'Super Admin',
  },
  {
    href: '/audit-logs',
    label: 'ประวัติการใช้งาน',
    icon: History,
    roles: ['super_admin'],
    badge: 'Super Admin',
  },
]

function canSeeAdminNavItem(
  item: (typeof adminNav)[number],
  session?: AuthSession | null
): boolean {
  if (!session?.role) return false
  if (item.href === '/user-management') {
    return canAccessUserManagement(session)
  }
  return item.roles.includes(session.role)
}

export function Sidebar({
  session,
  isCollapsed,
  onToggle,
  isMobileOpen = false,
  onMobileClose,
}: SidebarProps) {
  const pathname = usePathname()
  const router = useRouter()

  // Close mobile drawer on route change
  useEffect(() => {
    onMobileClose?.()
  }, [pathname, onMobileClose])

  // Close mobile drawer on Escape key
  useEffect(() => {
    if (!isMobileOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onMobileClose?.()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isMobileOpen, onMobileClose])

  // On mobile drawer, always show full expanded sidebar
  const effectiveCollapsed = isCollapsed && !isMobileOpen

  async function handleLogout() {
    onMobileClose?.()
    await fetch('/api/auth/logout', { method: 'POST' })
    router.push('/login')
    router.refresh()
  }

  const roleLabel =
    session?.role === 'super_admin'
      ? 'Super Admin'
      : session?.role === 'admin'
      ? 'Admin'
      : 'Payroll'

  const [activeWarehouse] = useActiveWarehouse(session?.warehouses?.[0] || '')
  // หมายเหตุ: ไม่ตรวจกับ session.warehouses เพราะ JWT อาจเก่ากว่าคลังที่เพิ่งได้รับสิทธิ์
  // (หน้า Dropdown ตรวจสิทธิ์จาก DB และแก้ค่านี้ให้ถูกต้องอยู่แล้ว)
  const userWarehouse = activeWarehouse || session?.warehouses?.[0] || '—'

  return (
    <>
      {/* Mobile Backdrop */}
      {isMobileOpen && (
        <div
          className="fixed inset-0 bg-[#16233D]/40 backdrop-blur-[1px] z-40 lg:hidden transition-opacity"
          onClick={onMobileClose}
          aria-hidden="true"
        />
      )}

      <aside
        className={cn(
          'fixed left-0 top-0 h-full bg-white text-[#16233D] flex flex-col z-50 border-r border-[#E1E6EF] transition-all duration-300 ease-in-out',
          'w-72',
          isCollapsed ? 'lg:w-16' : 'lg:w-72',
          isMobileOpen
            ? 'translate-x-0 shadow-2xl lg:shadow-none'
            : '-translate-x-full lg:translate-x-0'
        )}
      >
        {/* Top Section: Hamburger & Logo */}
        <div className="pt-4 px-4 pb-2">
          {/* Desktop Hamburger Toggle / Mobile Close Button */}
          <div className="flex items-center justify-between mb-4">
            <button
              type="button"
              onClick={onToggle}
              className="hidden lg:inline-flex text-[#5B6B85] hover:text-[#16233D] hover:bg-[#F4F6FA] p-1.5 rounded-lg transition-colors"
              title={isCollapsed ? 'ขยายเมนู' : 'ย่อเมนู'}
            >
              <Menu size={20} />
            </button>
            <div className="flex lg:hidden items-center justify-between w-full">
              <div className="flex items-center gap-2.5">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={LOGO_URL} alt="DEMS logo" className="w-8 h-8 object-contain flex-shrink-0" />
                <span className="font-extrabold text-[#16233D] text-lg tracking-tight leading-none">
                  DEMS
                </span>
              </div>
              <button
                type="button"
                onClick={onMobileClose}
                className="text-[#5B6B85] hover:text-[#16233D] hover:bg-[#F4F6FA] p-1.5 rounded-lg transition-colors"
                aria-label="ปิดเมนู"
              >
                <X size={20} />
              </button>
            </div>
          </div>

          {/* Logo and App Title (Desktop) */}
          <div className="hidden lg:block">
            {!effectiveCollapsed ? (
              <div className="flex items-center gap-3 px-1 py-1">
                {/* DEMS Logo */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={LOGO_URL} alt="DEMS logo" className="w-10 h-10 object-contain flex-shrink-0" />
                <div className="flex flex-col">
                  <span className="font-extrabold text-[#16233D] text-lg tracking-tight leading-none">
                    DEMS
                  </span>
                  <span className="text-[#5B6B85] text-[8px] font-semibold tracking-wider uppercase leading-tight mt-0.5">
                    Daily Employee<br />Management System
                  </span>
                </div>
              </div>
            ) : (
              <div className="flex justify-center py-1">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={LOGO_URL} alt="DEMS logo" className="w-9 h-9 object-contain flex-shrink-0" />
              </div>
            )}
          </div>
        </div>

        {/* Navigation */}
        <nav className="flex-1 px-2.5 py-3 overflow-y-auto space-y-5">
          {/* Group 1: เมนูหลัก */}
          <div>
            {!effectiveCollapsed && (
              <div className="px-3 pb-2 text-[11px] font-semibold text-[#5B6B85]">
                เมนูหลัก
              </div>
            )}
            <div className="space-y-1">
              {mainNav.map((item) => {
                if (item.roles && (!session?.role || !item.roles.includes(session.role))) {
                  return null
                }
                const Icon = item.icon
                const isActive = pathname.startsWith(item.href)
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={onMobileClose}
                    className={cn(
                      'sidebar-item',
                      isActive && 'active',
                      effectiveCollapsed && 'justify-center px-0 mx-0'
                    )}
                    title={effectiveCollapsed ? item.label : undefined}
                  >
                    <Icon size={18} className="flex-shrink-0" />
                    {!effectiveCollapsed && <span className="truncate">{item.label}</span>}
                  </Link>
                )
              })}
            </div>
          </div>

          {/* Group 2: การจัดการ */}
          {adminNav.some((n) => canSeeAdminNavItem(n, session)) && (
            <div>
              {!effectiveCollapsed && (
                <div className="px-3 pb-2 text-[11px] font-semibold text-[#5B6B85]">
                  การจัดการ
                </div>
              )}
              <div className="space-y-1">
                {adminNav.map((item) => {
                  if (!canSeeAdminNavItem(item, session)) return null
                  const Icon = item.icon
                  const isActive = pathname.startsWith(item.href)
                  const isSuperAdminItem = item.badge === 'Super Admin'
                  const showBadge =
                    item.badge && (!isSuperAdminItem || isSuperAdminSession(session))
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      onClick={onMobileClose}
                      className={cn(
                        'sidebar-item',
                        isActive && !isSuperAdminItem && 'active',
                        isSuperAdminItem &&
                          (isActive
                            ? '!bg-[#F3EEFE] !text-[#7C3AED] font-semibold'
                            : 'bg-[#F3EEFE]/40 hover:!bg-[#F3EEFE]/80 hover:!text-[#7C3AED]'),
                        effectiveCollapsed && 'justify-center px-0 mx-0'
                      )}
                      title={effectiveCollapsed ? item.label : undefined}
                    >
                      <Icon
                        size={18}
                        className={cn(
                          'flex-shrink-0',
                          isSuperAdminItem && isActive && '!text-[#7C3AED]'
                        )}
                      />
                      {!effectiveCollapsed && (
                        <div className="flex items-center justify-between flex-1 min-w-0">
                          <span className="whitespace-nowrap">{item.label}</span>
                          {showBadge && (
                            <span
                              className={cn(
                                'text-[10px] font-semibold px-2 py-0.5 rounded-full flex-shrink-0 ml-1.5 transition-colors',
                                isActive
                                  ? isSuperAdminItem
                                    ? 'bg-white text-[#7C3AED] shadow-sm'
                                    : 'bg-white text-[#2558B8] shadow-sm'
                                  : isSuperAdminItem
                                  ? 'bg-white/90 text-[#7C3AED]'
                                  : 'bg-[#F3EEFE] text-[#7C3AED]'
                              )}
                            >
                              {item.badge}
                            </span>
                          )}
                        </div>
                      )}
                    </Link>
                  )
                })}
              </div>
            </div>
          )}
        </nav>

        {/* Bottom Profile & Logout Footer */}
        <div className="border-t border-[#E1E6EF] p-3 mt-auto bg-white">
          <div
            className={cn(
              'flex items-center gap-3',
              effectiveCollapsed && 'justify-center'
            )}
          >
            {/* Avatar */}
            <div
              className={cn(
                'w-9 h-9 rounded-full flex items-center justify-center text-white text-xs font-bold flex-shrink-0 shadow-sm',
                session?.role === 'super_admin' ? 'bg-[#7C3AED]' : 'bg-[#2E6FE0]'
              )}
            >
              {getInitials(session?.name || 'U')}
            </div>

            {!effectiveCollapsed && (
              <div className="flex-1 min-w-0">
                <div className="text-sm font-semibold text-[#16233D] truncate leading-tight">
                  {session?.name || '—'}
                </div>
                <div className="text-xs text-[#5B6B85] truncate leading-tight mt-0.5">
                  {session?.role === 'super_admin'
                    ? 'Super Admin · ทุกคลัง'
                    : `${roleLabel} · ${userWarehouse}`}
                </div>
              </div>
            )}

            {!effectiveCollapsed && (
              <button
                type="button"
                onClick={handleLogout}
                className="text-[#5B6B85] hover:text-[#E5484D] hover:bg-[#FCE8E8]/50 p-1.5 rounded-lg transition-colors flex-shrink-0"
                title="ออกจากระบบ"
              >
                <LogOut size={17} />
              </button>
            )}
          </div>

          {effectiveCollapsed && (
            <button
              type="button"
              onClick={handleLogout}
              className="w-full flex justify-center mt-2 text-[#5B6B85] hover:text-[#E5484D] hover:bg-[#FCE8E8]/50 p-1.5 rounded-lg transition-colors"
              title="ออกจากระบบ"
            >
              <LogOut size={16} />
            </button>
          )}
        </div>
      </aside>
    </>
  )
}

